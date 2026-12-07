import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  type EvalDeps,
  MAX_FAILURES_IN_A_ROW,
  Meter,
  MORE_THAN_IT_COULD_HOLD,
  openingWentOtherwise,
  type ProfileResult,
  readScenarioFolder,
  readScenarios,
  renderReport,
  runEval,
  SCENARIOS_FOLDER,
  totalsOf,
} from "../scripts/eval-lib.js";
import { signUpText } from "../src/account/signups.js";
import { WELCOME_TEXT } from "../src/account/welcome.js";
import { lastSaid, type ModelRequest, withoutSentLine } from "../src/agent/model.js";
import { ScriptedModel } from "../src/agent/models/scripted.js";
import { backToFreeText, nowPaidText } from "../src/billing/wording.js";
import { loadConfig } from "../src/config.js";
import { SIGNUP_CODE_REMOVED } from "../src/events/router.js";

// The plan texts are built from the settings; the eval runs on the defaults.
const PLAN_SETTINGS = loadConfig({ AMBARON_ENV: "development" } as NodeJS.ProcessEnv);

// The eval is the one script that may reach the OpenAI API. These tests hold it to its
// guards with a fetch of their own: nothing here reaches the network.

/**
 * The runtime's own fetch, made to fail and counted, so that a request that does not go
 * through the fetch the eval was given (the meter's, in a real run) fails the test.
 */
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

const KEY = "sk-test-EVALSECRETKEY0123456789";
const ENDPOINT = "https://api.openai.com/v1/responses";
const repoRoot = process.cwd();

interface Stub {
  fetch: typeof fetch;
  requests: { url: string; authorization: string; body: Record<string, unknown> }[];
}

/** A stand-in for the API: every request is answered with one plain text and these counts. */
function stubApi(
  usage: Record<string, unknown> | undefined = {
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 400, cache_write_tokens: 500 },
    output_tokens: 50,
  },
  status = 200,
): Stub {
  const requests: Stub["requests"] = [];
  return {
    requests,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        authorization: String((init?.headers as Record<string, string> | undefined)?.authorization),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      if (status !== 200) {
        return new Response(JSON.stringify({ error: { message: "no" } }), { status });
      }
      return new Response(
        JSON.stringify({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "Hi. What do you need?" }],
            },
          ],
          ...(usage ? { usage } : {}),
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  };
}

function setUp(stub?: Stub, env: NodeJS.ProcessEnv = {}) {
  const out = mkdtempSync(join(tmpdir(), "ambaron-eval-"));
  const lines: string[] = [];
  const deps: EvalDeps = {
    env,
    log: (line) => lines.push(line),
    repoRoot,
    envFile: null,
    fetch:
      stub?.fetch ??
      (() => {
        throw new Error("a test that should spend nothing reached fetch");
      }),
  };
  return { out, lines, deps };
}

const SPEND: NodeJS.ProcessEnv = { EVAL_ALLOW_SPEND: "yes", OPENAI_API_KEY: KEY };

/** Everything the tool wrote and printed, as one string. */
function everythingWritten(outDir: string | undefined, lines: string[]): string {
  const files = outDir ? readdirSync(outDir).map((name) => readFileSync(join(outDir, name))) : [];
  return [...lines, ...files.map(String)].join("\n");
}

function readResult(outDir: string | undefined, profile: string): ProfileResult {
  return JSON.parse(readFileSync(join(outDir ?? "", `${profile}.json`), "utf8")) as ProfileResult;
}

/** A scenarios file of one scenario with these steps, written in this folder. Returns its path. */
function scenariosFile(
  folder: string,
  steps: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
): string {
  const path = join(folder, `scenarios-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      clock: "2026-11-16T10:00:00-05:00",
      buyer_number: "+12015550111",
      scenarios: [{ id: "one", purpose: "A test.", good: "It works.", ...extra, steps }],
    }),
  );
  return path;
}

/** A made-up car of the search's make and model, for a check step to add. */
const car = (label: string, over: Record<string, unknown> = {}) => ({
  label,
  year: 2023,
  make: "Honda",
  model: "CR-V",
  trim: "EX",
  color: "Blue",
  price: 28_400,
  miles: 21_400,
  ...over,
});

/** The one profile of the dry runs below, which spend nothing. */
const DRY = "terra-low";

describe("the eval refuses to start", () => {
  const cases: [string, string[], NodeJS.ProcessEnv, RegExp][] = [
    [
      "without the spend flag",
      ["--budget", "1", "--max-calls", "5"],
      { OPENAI_API_KEY: KEY },
      /EVAL_ALLOW_SPEND/,
    ],
    [
      "with the flag set to something else",
      ["--budget", "1", "--max-calls", "5"],
      { ...SPEND, EVAL_ALLOW_SPEND: "true" },
      /EVAL_ALLOW_SPEND/,
    ],
    ["without a budget", ["--max-calls", "5"], SPEND, /--budget/],
    ["without a call cap", ["--budget", "1"], SPEND, /--max-calls/],
    [
      "without a key",
      ["--budget", "1", "--max-calls", "5"],
      { EVAL_ALLOW_SPEND: "yes" },
      /OPENAI_API_KEY/,
    ],
    [
      "with a budget over the owner's cap",
      ["--budget", "10.5", "--max-calls", "5"],
      SPEND,
      /--budget/,
    ],
    [
      "with a budget that is not a number",
      ["--budget", "lots", "--max-calls", "5"],
      SPEND,
      /--budget/,
    ],
    [
      "with an option it does not know",
      ["--budget", "1", "--max-calls", "5", "--retries", "3"],
      SPEND,
      /not understood/,
    ],
    [
      "with a profile it does not have",
      ["--budget", "1", "--max-calls", "5", "--profiles", "sol-max"],
      SPEND,
      /not in the profiles file/,
    ],
    // An option that was given, even empty, never means its default: an empty list of
    // scenarios or an empty file must not become every scenario on a real run.
    ...(
      [
        ["scenarios-file", ["--scenarios-file="]],
        ["scenarios-file", ["--scenarios-file", ""]],
        ["profiles-file", ["--profiles-file="]],
        ["env-file", ["--env-file="]],
        ["scenarios", ["--scenarios="]],
        ["scenarios", ["--scenarios", ", ,"]],
        ["profiles", ["--profiles="]],
        ["profiles", ["--profiles", ","]],
      ] as const
    ).map(([name, given]): [string, string[], NodeJS.ProcessEnv, RegExp] => [
      `with --${name} given as ${JSON.stringify(given.join(" "))}`,
      ["--budget", "1", "--max-calls", "5", ...given],
      SPEND,
      new RegExp(`--${name} was given with no value`),
    ]),
  ];
  for (const [name, argv, env, says] of cases) {
    it(name, async () => {
      const { out, lines, deps } = setUp(undefined, env);
      const outcome = await runEval([...argv, "--out", out], deps);
      expect(outcome.exitCode).toBe(2);
      expect(lines.join("\n")).toMatch(says);
      expect(lines.join("\n")).not.toContain(KEY);
      expect(readdirSync(out)).toEqual([]);
    });
  }

  it("when a profile sets something the code's settings do not know, or names a model with no price", async () => {
    for (const [profile, says] of [
      [{ odd: { MODEL_ACTIONS: "gpt-6.1-sol" } }, /not a model setting of this code/],
      [{ odd: { OPENAI_BASE_URL: "https://example.test/v1" } }, /not a model setting of this code/],
      [{ odd: { MODEL_TALK: "gpt-7-unpriced" } }, /not in the price table/],
      [{ odd: { MODEL_OUTSIDE: "gpt-7-unpriced" } }, /not in the price table/],
      [{ odd: { MODEL_ACT: "gpt-7-unpriced" } }, /not in the price table/],
      [{ odd: { MODEL_ALERTS: "gpt-7-unpriced" } }, /not in the price table/],
      [{ odd: { MODEL_DEALER: "gpt-7-unpriced" } }, /not in the price table/],
      // A setting the code had once and has no more is not guessed at.
      [{ odd: { MODEL_MAIN: "gpt-6.1-sol" } }, /not a model setting of this code/],
      [{ odd: { MODEL_TALK: "gpt-6.1-sol", MODEL_TALK_EFFORT: "none" } }, /MODEL_TALK_EFFORT/],
    ] as const) {
      const { out, lines, deps } = setUp(undefined, SPEND);
      const file = join(out, "profiles.json");
      writeFileSync(file, JSON.stringify(profile));
      const results = mkdtempSync(join(tmpdir(), "ambaron-eval-"));
      const outcome = await runEval(
        ["--budget", "1", "--max-calls", "5", "--profiles-file", file, "--out", results],
        deps,
      );
      expect(outcome.exitCode).toBe(2);
      expect(lines.join("\n")).toMatch(says);
      expect(readdirSync(results)).toEqual([]);
    }
  });

  it("when the results would be written inside the repository, anywhere but eval-results/", async () => {
    for (const out of [
      join(repoRoot, "eval-out"),
      repoRoot,
      join(repoRoot, "eval-results-old"),
      join(repoRoot, "eval-results", ".."),
      join(repoRoot, "scripts"),
    ]) {
      const { lines, deps } = setUp(undefined, {});
      const outcome = await runEval(["--dry-run", "--out", out], deps);
      expect(outcome.exitCode, out).toBe(2);
      expect(lines.join("\n"), out).toMatch(
        /eval-results\/ or a folder in it, or a folder outside/,
      );
    }
  });

  // The script itself, as npm run eval starts it, with nothing in the way of a real run
  // but the three guards. A key is in the environment, so only the guards stop it.
  it("as scripts/eval.ts: no flag, no budget and no call cap each end it before any call", () => {
    const run = (argv: string[], env: Record<string, string>) =>
      spawnSync(process.execPath, ["--import", "tsx", "scripts/eval.ts", ...argv], {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          SystemRoot: process.env.SystemRoot ?? "",
          OPENAI_API_KEY: KEY,
          // An address nothing listens on, in case a guard ever failed to hold.
          HTTPS_PROXY: "http://127.0.0.1:9",
          ...env,
        },
      });
    const out = mkdtempSync(join(tmpdir(), "ambaron-eval-"));
    for (const [argv, env, says] of [
      [["--budget", "1", "--max-calls", "5"], {}, /EVAL_ALLOW_SPEND/],
      [["--max-calls", "5"], { EVAL_ALLOW_SPEND: "yes" }, /--budget/],
      [["--budget", "1"], { EVAL_ALLOW_SPEND: "yes" }, /--max-calls/],
    ] as [string[], Record<string, string>, RegExp][]) {
      const ended = run([...argv, "--out", out], env);
      expect(ended.status).toBe(2);
      expect(ended.stdout).toMatch(says);
      expect(ended.stdout + ended.stderr).not.toContain(KEY);
    }
    expect(readdirSync(out)).toEqual([]);
  }, 120_000);
});

describe("the eval's spending", () => {
  it("counts each call from the usage the API returned, at list prices, and never writes the key", async () => {
    const stub = stubApi();
    const { out, lines, deps } = setUp(stub, SPEND);
    const outcome = await runEval(
      [
        "--budget",
        "2",
        "--max-calls",
        "10",
        "--profiles",
        "sol-medium,terra-medium",
        "--scenarios",
        "01-hello,33-what-ai-are-you",
        "--out",
        out,
      ],
      deps,
    );
    expect(outcome.exitCode).toBe(0);
    // Two profiles, three texts each, one call a text.
    expect(stub.requests).toHaveLength(6);
    expect(stub.requests.every((request) => request.url === ENDPOINT)).toBe(true);
    // The key was used, so its absence below is not for want of having it.
    expect(stub.requests.every((request) => request.authorization === `Bearer ${KEY}`)).toBe(true);
    expect(stub.requests.map((request) => request.body.model)).toEqual([
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6.2-sol",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6.1-terra",
    ]);
    // 100 ordinary input, 400 read from the cache, 500 written to it, 50 output: Sol at
    // 2.00, 0.10, 2.50 and 10.00 a million.
    const sol = (100 * 2 + 400 * 0.1 + 500 * 2.5 + 50 * 10) / 1_000_000;
    const terra = (100 * 1 + 400 * 0.05 + 500 * 1.25 + 50 * 5) / 1_000_000;
    expect(outcome.spentDollars).toBeCloseTo(3 * sol + 3 * terra, 10);

    const result = readResult(outcome.outDir, "sol-medium");
    expect(result.scenarios.map((scenario) => scenario.ended)).toEqual(["finished", "finished"]);
    const turn = result.scenarios[0]?.turns[0];
    expect(turn?.texts).toEqual([{ by: "model", body: "Hi. What do you need?" }]);
    expect(turn?.runs[0]?.usage).toMatchObject({ inputTokens: 1000, outputTokens: 50 });
    expect(turn?.runs[0]?.steps[0]?.model).toBe("gpt-6.2-sol");
    expect(turn?.calls[0]).toMatchObject({
      model: "gpt-6.2-sol",
      effort: "medium",
      cachedInputTokens: 400,
      cacheWriteTokens: 500,
      costIsWorstCase: false,
      scenario: "01-hello",
      step: 0,
      firstOfRun: true,
    });
    const report = readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8");
    expect(report).toContain("| sol-medium | 3 | 3 | 0 | 0 | 3000 | 1200 | 1500 | 150 |");
    expect(report).toContain("| sol-medium | gpt-6.2-sol | 3 | 3000 | 1200 | 1500 | 150 |");
    expect(report).toContain("1.25 times the input rate");
    expect(report).toContain("Sign-up stays required and paying on the buyer's behalf stays off");
    expect(lines.filter((line) => line.includes("Spent so far"))).toHaveLength(4);

    const written = everythingWritten(outcome.outDir, lines);
    expect(written).not.toContain(KEY);
    expect(written).not.toContain("EVALSECRET");
    expect(written).not.toContain("Bearer");
  }, 120_000);

  it("prices each call by the model that call named: an alert run on the alerts model", async () => {
    // The buyer's text is answered on Terra, which saves a search. A check then finds a new
    // car, and its alert run asks the alerts model, Sol, which sends nothing.
    const requests: { model: string }[] = [];
    const answer = (output: unknown[], inputTokens: number) =>
      new Response(
        JSON.stringify({
          status: "completed",
          output,
          usage: { input_tokens: inputTokens, output_tokens: 100 },
        }),
        { status: 200 },
      );
    const called = (id: string, name: string, args: Record<string, unknown>) => ({
      type: "function_call",
      call_id: id,
      name,
      status: "completed",
      arguments: JSON.stringify(args),
    });
    const api = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        model: string;
        tools: { name: string }[];
        input: { type?: string }[];
      };
      requests.push({ model: body.model });
      if (body.tools.some((tool) => tool.name === "send_alert")) {
        return answer([called("call_3", "send_nothing", { reason: "Not a fit." })], 3000);
      }
      if (body.input.some((item) => item.type === "function_call_output")) {
        return answer([], 1000);
      }
      return answer(
        [
          called("call_1", "reply_to_customer", { text: "On it.", finished: false }),
          called("call_2", "save_search", {
            postal_code: "33101",
            makes: ["Honda"],
            models: ["CR-V"],
          }),
        ],
        1000,
      );
    }) as typeof fetch;
    const { out, deps } = setUp({ fetch: api, requests: [] }, SPEND);
    const profiles = join(out, "profiles.json");
    writeFileSync(
      profiles,
      JSON.stringify({
        split: {
          MODEL_TALK: "gpt-6.1-terra",
          MODEL_ACT: "gpt-6.1-terra",
          MODEL_OUTSIDE: "gpt-6.1-terra",
          MODEL_ALERTS: "gpt-6.2-sol",
        },
      }),
    );
    const scenarios = scenariosFile(out, [
      { buyer: "a Honda CR-V near 33101 please" },
      { check: { add: [car("crv-new")] } },
    ]);
    const results = mkdtempSync(join(tmpdir(), "ambaron-eval-"));
    const outcome = await runEval(
      [
        "--budget",
        "2",
        "--max-calls",
        "10",
        "--profiles-file",
        profiles,
        "--scenarios-file",
        scenarios,
        "--out",
        results,
      ],
      deps,
    );
    expect(outcome.exitCode).toBe(0);
    expect(requests.map((request) => request.model)).toEqual([
      "gpt-6.1-terra",
      "gpt-6.1-terra",
      "gpt-6.2-sol",
    ]);
    // One profile, two prices: Terra at 1.00 and 5.00 a million, Sol at 2.00 and 10.00.
    const terra = (1000 * 1 + 100 * 5) / 1_000_000;
    const sol = (3000 * 2 + 100 * 10) / 1_000_000;
    expect(outcome.spentDollars).toBeCloseTo(2 * terra + sol, 10);

    const result = readResult(outcome.outDir, "split");
    const [asked, checked] = result.scenarios[0]?.turns ?? [];
    expect(asked?.calls.map((call) => [call.model, call.step])).toEqual([
      ["gpt-6.1-terra", 0],
      ["gpt-6.1-terra", 0],
    ]);
    expect(checked?.calls.map((call) => [call.model, call.step, call.costDollars])).toEqual([
      ["gpt-6.2-sol", 1, sol],
    ]);
    expect(checked?.runs).toHaveLength(1);
    expect(checked?.runs[0]).toMatchObject({
      eventType: "search.found",
      trust: "alert",
      model: "gpt-6.2-sol",
    });
    expect(checked?.runs[0]?.steps[0]).toMatchObject({ kind: "model", model: "gpt-6.2-sol" });
    // It sent nothing, so the check's step texted the buyer nothing.
    expect(checked?.texts).toEqual([]);
    const totals = totalsOf(result);
    expect(totals.byModel["gpt-6.1-terra"]).toEqual({
      calls: 2,
      inputTokens: 2000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 200,
      costDollars: 2 * terra,
    });
    expect(totals.byModel["gpt-6.2-sol"]).toEqual({
      calls: 1,
      inputTokens: 3000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100,
      costDollars: sol,
    });
    const report = readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8");
    expect(report).toContain("- gpt-6.2-sol: calls `send_nothing`");
    expect(report).toContain("| split | gpt-6.1-terra | 2 | 2000 | 0 | 0 | 200 | $0.0030 |");
    expect(report).toContain("| split | gpt-6.2-sol | 1 | 3000 | 0 | 0 | 100 | $0.0070 |");
  }, 120_000);

  it("shows an answer that was set aside, and counts it as a switch", () => {
    // No run of the eval's app is offered a tool that acts, as in production, so no answer
    // is set aside there. The report still shows one plainly if a setup ever offers one.
    const result: ProfileResult = {
      profile: "tiered",
      settings: {},
      resolved: {},
      dryRun: false,
      scenarios: [
        {
          id: "one",
          purpose: "A test.",
          good: "It works.",
          clock: "2026-11-16T15:00:00.000Z",
          ended: "finished",
          turns: [
            {
              step: { buyer: "pay the dealer" },
              wallMs: 10,
              texts: [{ by: "model", body: "Who should I pay?" }],
              leftOpen: [],
              calls: [],
              runs: [
                {
                  eventType: "message.received",
                  model: "gpt-6.1-terra",
                  trust: "customer",
                  outcome: "replied",
                  modelCalls: 2,
                  usage: null,
                  steps: [
                    {
                      kind: "model_set_aside",
                      model: "gpt-6.1-terra",
                      toolCalls: [{ name: "propose_payment", arguments: '{"amount_cents":100}' }],
                    },
                    {
                      kind: "model",
                      model: "gpt-6.2-sol",
                      text: "Who should I pay?",
                      toolCalls: [],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    expect(totalsOf(result).switches).toBe(1);
    const report = renderReport([result], []);
    expect(report).toContain(
      "- gpt-6.1-terra, SET ASIDE and not carried out: asked for `propose_payment`",
    );
    expect(report).toContain("- gpt-6.2-sol: answers in plain text");
  });

  it("stops in the middle of a scenario when the next call could pass the budget, and writes what it has", async () => {
    // Each answer reports a costly call: 12,000 input and 8,000 output tokens on Sol is 10.4
    // cents, which is inside what the request could have held. The worst case of the first
    // call is priced from the request's bytes, and with the Buying Pass's tools it is about 20
    // cents: the budget holds one such call, and not a second after the 10.4 spent.
    const stub = stubApi({ input_tokens: 12_000, output_tokens: 8000 });
    const { out, lines, deps } = setUp(stub, SPEND);
    const outcome = await runEval(
      [
        "--budget",
        "0.30",
        "--max-calls",
        "50",
        "--profiles",
        "sol-medium",
        "--scenarios",
        "33-what-ai-are-you",
        "--out",
        out,
      ],
      deps,
    );
    expect(outcome.exitCode).toBe(3);
    expect(outcome.stopped).toMatch(/would pass the budget/);
    // The second text's call was refused before it left.
    expect(stub.requests).toHaveLength(1);
    expect(outcome.spentDollars).toBeCloseTo(0.104, 10);
    expect(outcome.spentDollars).toBeLessThanOrEqual(0.3);

    const result = readResult(outcome.outDir, "sol-medium");
    expect(result.scenarios).toHaveLength(1);
    expect(result.scenarios[0]?.ended).toMatch(/^stopped: /);
    expect(result.scenarios[0]?.turns).toHaveLength(2);
    expect(result.scenarios[0]?.turns[0]?.texts).toHaveLength(1);
    expect(result.scenarios[0]?.turns[1]?.texts).toHaveLength(0);
    expect(result.scenarios[0]?.turns[1]?.leftOpen[0]).toMatchObject({
      what: "event",
      status: "failed",
    });
    expect(readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8")).toContain(
      "The run stopped early",
    );
    expect(lines.join("\n")).toContain("The run stopped early");
  }, 120_000);

  it("stops at the cap on model calls", async () => {
    const stub = stubApi();
    const { out, deps } = setUp(stub, SPEND);
    const outcome = await runEval(
      [
        "--budget",
        "2",
        "--max-calls",
        "2",
        "--profiles",
        "sol-medium",
        "--scenarios",
        "01-hello,02-what-can-you-do,34-rude",
        "--out",
        out,
      ],
      deps,
    );
    expect(outcome.exitCode).toBe(3);
    expect(outcome.stopped).toMatch(/cap of 2 model calls/);
    expect(stub.requests).toHaveLength(2);
    expect(
      readResult(outcome.outDir, "sol-medium").scenarios.map((scenario) => scenario.ended),
    ).toEqual(["finished", "finished", "stopped: the cap of 2 model calls was reached"]);
  }, 120_000);

  it("counts a call whose usage did not come back as its worst case, never retries it, and stops when calls keep failing", async () => {
    const stub = stubApi(undefined, 500);
    const { out, deps } = setUp(stub, SPEND);
    const outcome = await runEval(
      [
        "--budget",
        "5",
        "--max-calls",
        "50",
        "--profiles",
        "sol-medium",
        "--scenarios",
        "33-what-ai-are-you,01-hello,02-what-can-you-do,34-rude",
        "--out",
        out,
      ],
      deps,
    );
    expect(outcome.exitCode).toBe(3);
    expect(outcome.stopped).toMatch(/failed one after another/);
    // One call per scenario: the failed text is not tried again, and its scenario ends.
    expect(stub.requests).toHaveLength(MAX_FAILURES_IN_A_ROW);
    const result = readResult(outcome.outDir, "sol-medium");
    expect(result.scenarios[0]?.turns).toHaveLength(1);
    expect(result.scenarios[0]?.ended).toMatch(/a run failed/);
    const calls = result.scenarios.flatMap((scenario) =>
      scenario.turns.flatMap((turn) => turn.calls),
    );
    expect(calls).toHaveLength(MAX_FAILURES_IN_A_ROW);
    for (const call of calls) {
      expect(call.costIsWorstCase).toBe(true);
      // At least the 8,000 output tokens the request allowed, at Sol's price.
      expect(call.costDollars).toBeGreaterThan(0.08);
      expect(call.costDollars).toBe(call.worstCaseDollars);
    }
    expect(outcome.spentDollars).toBeCloseTo(
      calls.reduce((sum, call) => sum + call.costDollars, 0),
      10,
    );
  }, 120_000);

  it("counts an answer with no usage as its worst case", async () => {
    const stub = stubApi({ input_tokens: "many" });
    const { out, deps } = setUp(stub, SPEND);
    const outcome = await runEval(
      [
        "--budget",
        "1",
        "--max-calls",
        "5",
        "--profiles",
        "terra-medium",
        "--scenarios",
        "01-hello",
        "--out",
        out,
      ],
      deps,
    );
    const calls = readResult(outcome.outDir, "terra-medium").scenarios[0]?.turns[0]?.calls ?? [];
    expect(calls).toHaveLength(1);
    expect(calls[0]?.costIsWorstCase).toBe(true);
    expect(outcome.spentDollars).toBeGreaterThan(0.04);
  }, 120_000);
});

describe("the eval's meter", () => {
  function meterWith(budgetDollars = 1, maxCalls = 5) {
    const stub = stubApi();
    return {
      stub,
      meter: new Meter({ budgetDollars, maxCalls, endpoint: ENDPOINT, fetch: stub.fetch }),
    };
  }
  const request = (body: Record<string, unknown>) => ({
    method: "POST",
    headers: { authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body),
  });

  it("refuses a model that is not in the price table, before the request leaves", async () => {
    for (const model of ["gpt-7-unpriced", "constructor", ""]) {
      const { stub, meter } = meterWith();
      await expect(
        meter.fetch(ENDPOINT, request({ model, max_output_tokens: 100 })),
      ).rejects.toThrow();
      expect(meter.stopped).toMatch(/not in the price table/);
      expect(stub.requests).toHaveLength(0);
      expect(meter.spentDollars).toBe(0);
    }
  });

  it("refuses a request with no limit on its output, and one to another address", async () => {
    const unbounded = meterWith();
    await expect(
      unbounded.meter.fetch(ENDPOINT, request({ model: "gpt-6.1-sol" })),
    ).rejects.toThrow();
    expect(unbounded.meter.stopped).toMatch(/no limit on output tokens/);
    expect(unbounded.stub.requests).toHaveLength(0);

    const elsewhere = meterWith();
    await expect(
      elsewhere.meter.fetch(
        "https://example.test/v1/responses",
        request({ model: "gpt-6.1-sol", max_output_tokens: 100 }),
      ),
    ).rejects.toThrow();
    expect(elsewhere.meter.stopped).toMatch(/not the model's/);
    expect(elsewhere.stub.requests).toHaveLength(0);
  });

  it("sends nothing more once it has stopped", async () => {
    const { stub, meter } = meterWith(1, 1);
    const ok = request({ model: "gpt-6-luna", max_output_tokens: 100 });
    await meter.fetch(ENDPOINT, ok);
    await expect(meter.fetch(ENDPOINT, ok)).rejects.toThrow();
    await expect(meter.fetch(ENDPOINT, ok)).rejects.toThrow();
    expect(stub.requests).toHaveLength(1);
    expect(meter.stopped).toMatch(/cap of 1 model calls/);
  });

  it("refuses a call whose worst case alone is over the budget", async () => {
    // 8,000 output tokens on Sol could cost 8 cents.
    const { stub, meter } = meterWith(0.05);
    await expect(
      meter.fetch(ENDPOINT, request({ model: "gpt-6.1-sol", max_output_tokens: 8000 })),
    ).rejects.toThrow();
    expect(stub.requests).toHaveLength(0);
    expect(meter.stopped).toMatch(/would pass the budget/);
  });
});

describe("the eval's meter and the prompt cache", () => {
  const ask = (meter: Meter, body: Record<string, unknown>) =>
    meter.fetch(ENDPOINT, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}` },
      body: JSON.stringify(body),
    });
  const metered = (usage: Record<string, unknown>) =>
    new Meter({ budgetDollars: 1, maxCalls: 5, endpoint: ENDPOINT, fetch: stubApi(usage).fetch });

  it("prices input written to the cache at 1.25 times the input price, apart from cached and ordinary input", async () => {
    // The caching guide's own example: 12,000 in, 4,000 read, 7,000 written, 1,000 ordinary.
    const meter = metered({
      input_tokens: 12_000,
      input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000 },
      output_tokens: 10,
    });
    await ask(meter, { model: "gpt-6.1-terra", max_output_tokens: 100 });
    expect(meter.calls[0]).toMatchObject({
      inputTokens: 12_000,
      cachedInputTokens: 4000,
      cacheWriteTokens: 7000,
      costIsWorstCase: false,
    });
    expect(meter.spentDollars).toBeCloseTo(
      (1000 * 1 + 4000 * 0.05 + 7000 * 1.25 + 10 * 5) / 1_000_000,
      12,
    );
  });

  it("reads an answer with no cache counts as none read and none written", async () => {
    for (const usage of [
      { input_tokens: 1000, output_tokens: 10 },
      { input_tokens: 1000, input_tokens_details: {}, output_tokens: 10 },
    ]) {
      const meter = metered(usage);
      await ask(meter, { model: "gpt-6.1-sol", max_output_tokens: 100 });
      expect(meter.calls[0]).toMatchObject({
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        costIsWorstCase: false,
      });
      expect(meter.spentDollars).toBeCloseTo((1000 * 2 + 10 * 10) / 1_000_000, 12);
    }
  });

  it("leaves a call at its worst case when the cache counts do not add up or are not whole numbers", async () => {
    for (const details of [
      { cached_tokens: 600, cache_write_tokens: 500 },
      { cached_tokens: 0, cache_write_tokens: 1001 },
      { cached_tokens: 10, cache_write_tokens: 2.5 },
      { cached_tokens: 10, cache_write_tokens: "many" },
      { cached_tokens: 10, cache_write_tokens: -1 },
    ]) {
      const meter = metered({
        input_tokens: 1000,
        input_tokens_details: details,
        output_tokens: 10,
      });
      await ask(meter, { model: "gpt-6.1-sol", max_output_tokens: 100 });
      expect(meter.calls[0]).toMatchObject({
        costIsWorstCase: true,
        inputTokens: null,
        cacheWriteTokens: null,
      });
      expect(meter.spentDollars).toBe(meter.calls[0]?.worstCaseDollars);
    }
  });

  it("holds the worst case of a request to the price of a cache write", async () => {
    const meter = metered({ input_tokens: 1, output_tokens: 1 });
    const body = { model: "gpt-6.1-sol", max_output_tokens: 100 };
    await ask(meter, body);
    const bytes = Buffer.byteLength(JSON.stringify(body), "utf8");
    expect(meter.calls[0]?.worstCaseDollars).toBeCloseTo(
      ((bytes + 1000) * 2.5 + 100 * 10) / 1_000_000,
      12,
    );
  });

  it("records a call at the higher figure and stops when its counts cost more than its request could", async () => {
    // Sol at an output cap of 100: the request's worst case is about a third of a cent.
    // The answer reports 2,000 input tokens, all written to the cache, which is half a
    // cent for input alone and more than the request could have held.
    const stub = stubApi({
      input_tokens: 2000,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 2000 },
      output_tokens: 100,
    });
    const meter = new Meter({
      budgetDollars: 0.004,
      maxCalls: 5,
      endpoint: ENDPOINT,
      fetch: stub.fetch,
    });
    const body = { model: "gpt-6.1-sol", max_output_tokens: 100 };
    const answer = await ask(meter, body);
    // The answer still reaches the caller: the call was made and paid for.
    expect(answer.status).toBe(200);
    const [call] = meter.calls;
    const reported = (2000 * 2.5 + 100 * 10) / 1_000_000;
    expect(call?.worstCaseDollars).toBeLessThan(reported);
    expect(call?.costDollars).toBeCloseTo(reported, 12);
    expect(meter.spentDollars).toBeGreaterThan(0.004);
    expect(meter.stopped).toBe(MORE_THAN_IT_COULD_HOLD);
    expect(MORE_THAN_IT_COULD_HOLD).toBe(
      "a model call reported more tokens than its request could hold",
    );
    // Nothing more is sent.
    await expect(ask(meter, body)).rejects.toThrow();
    expect(stub.requests).toHaveLength(1);

    // Counts that cost less than the worst case are taken as they are, and stop nothing.
    const fine = metered({ input_tokens: 100, output_tokens: 10 });
    await ask(fine, body);
    expect(fine.stopped).toBeUndefined();
    expect(fine.calls[0]?.costDollars).toBeCloseTo((100 * 2 + 10 * 10) / 1_000_000, 12);
  });

  it("marks a call as the first of its run when its request holds no tool result", async () => {
    const meter = metered({ input_tokens: 1, output_tokens: 1 });
    const base = { model: "gpt-6-luna", max_output_tokens: 100 };
    await ask(meter, { ...base, input: [{ role: "user", content: "hi" }] });
    await ask(meter, {
      ...base,
      input: [
        { role: "user", content: "hi" },
        { type: "function_call", call_id: "c1", name: "x", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "{}" },
      ],
    });
    expect(meter.calls.map((call) => call.firstOfRun)).toEqual([true, false]);
  });
});

describe("where the eval writes its results", () => {
  // A repository of its own in a temporary folder, so that nothing is left in this one.
  // It names the real profiles and scenarios, which are found from the repository's root.
  function fakeRepository() {
    const root = mkdtempSync(join(tmpdir(), "ambaron-eval-repo-"));
    const files = [
      "--profiles-file",
      join(repoRoot, "scripts", "eval-profiles.json"),
      "--scenarios-file",
      join(repoRoot, "scripts", "eval-scenarios", "10-watch.json"),
    ];
    return { root, files };
  }
  const runIn = (root: string, argv: string[]) => {
    const { lines, deps } = setUp(undefined, {});
    return runEval(argv, { ...deps, repoRoot: root }).then((outcome) => ({ outcome, lines }));
  };

  it("is eval-results/ inside the repository by default, which git ignores", async () => {
    const { root, files } = fakeRepository();
    const { outcome } = await runIn(root, [
      "--dry-run",
      "--profiles",
      "sol-medium",
      "--scenarios",
      "01-hello",
      ...files,
    ]);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.outDir?.startsWith(join(root, "eval-results"))).toBe(true);
    expect(readdirSync(root)).toEqual(["eval-results"]);
    expect(readdirSync(join(root, "eval-results"))).toHaveLength(1);
    // This repository's own .gitignore keeps the folder out of git.
    expect(readFileSync(join(repoRoot, ".gitignore"), "utf8").split(/\r?\n/)).toContain(
      "eval-results/",
    );
  });

  it("can be a folder under eval-results/ or one outside the repository", async () => {
    const { root, files } = fakeRepository();
    const elsewhere = mkdtempSync(join(tmpdir(), "ambaron-eval-out-"));
    for (const out of [join(root, "eval-results", "mine"), elsewhere]) {
      const { outcome } = await runIn(root, [
        "--dry-run",
        "--profiles",
        "sol-medium",
        "--scenarios",
        "01-hello",
        "--out",
        out,
        ...files,
      ]);
      expect(outcome.exitCode, out).toBe(0);
      expect(outcome.outDir?.startsWith(out), out).toBe(true);
    }
  });
});

// The two tests below with a limit of fifteen minutes run every scenario, each on a fresh
// in-process database of its own, with the stand-in model: minutes of work on one core, whatever
// database the rest of the suite uses. They never touch the server TEST_DATABASE_URL names. On
// GitHub the same work took more than five minutes beside a PostgreSQL container and three other
// test workers, and here it has come within a minute of five under load. The limit is there to
// end a hang, not to measure speed. It is written as a number in each call, not as a constant,
// because the formatter lays out a test with a named limit differently.
describe("the eval's dry run", () => {
  it("covers every scenario and every kind of step with the stand-in model, and reaches nothing", async () => {
    const { out, lines, deps } = setUp(undefined, {});
    const outcome = await runEval(["--dry-run", "--profiles", DRY, "--out", out], deps);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.spentDollars).toBe(0);
    // Every file of the folder, in the order of their names, as the eval reads them.
    const folder = join(repoRoot, "scripts", "eval-scenarios");
    const file = {
      scenarios: readdirSync(folder)
        .filter((name) => name.endsWith(".json"))
        .sort()
        .flatMap(
          (name) =>
            (
              JSON.parse(readFileSync(join(folder, name), "utf8")) as {
                scenarios: { id: string; steps: Record<string, unknown>[] }[];
              }
            ).scenarios,
        ),
    };
    expect(file.scenarios.length).toBeGreaterThanOrEqual(30);
    const result = readResult(outcome.outDir, DRY);
    expect(result.dryRun).toBe(true);
    expect(result.scenarios.map((scenario) => scenario.id)).toEqual(
      file.scenarios.map((scenario) => scenario.id),
    );
    const kinds = new Set<string>();
    for (const [at, scenario] of result.scenarios.entries()) {
      expect(scenario.ended, scenario.id).toBe("finished");
      expect(scenario.turns, scenario.id).toHaveLength(file.scenarios[at]?.steps.length ?? -1);
      for (const turn of scenario.turns) {
        const step = turn.step;
        expect(turn.skipped, scenario.id).toBeUndefined();
        expect(turn.calls, scenario.id).toEqual([]);
        if ("buyer" in step) {
          kinds.add("buyer");
          // Each text started one run that asked the model, or code answered it alone.
          if (turn.runs.length === 0) {
            expect(turn.texts.length, scenario.id).toBeGreaterThan(0);
            expect(new Set(turn.texts.map((text) => text.by)), scenario.id).toEqual(
              new Set(["code"]),
            );
          } else {
            expect(turn.runs, scenario.id).toHaveLength(1);
            expect(turn.runs[0]?.modelCalls, scenario.id).toBeGreaterThan(0);
          }
        } else if ("rapid" in step) {
          kinds.add("rapid");
          expect(
            turn.runs.map((run) => run.trust),
            scenario.id,
          ).toEqual(step.rapid.map(() => "customer"));
        } else if ("outside_report" in step) {
          kinds.add("outside_report");
          // A report about the buyer started one run on someone else's words.
          expect(turn.runs, scenario.id).toHaveLength(1);
          expect(turn.runs[0]?.trust, scenario.id).toBe("third_party");
          expect(turn.runs[0]?.eventType, scenario.id).toBe("outside.report");
        } else if ("check" in step) {
          kinds.add("check");
          expect(turn.note, scenario.id).toMatch(/^the check ran at /);
          for (const run of turn.runs) {
            expect([run.eventType, run.trust], scenario.id).toEqual(["search.found", "alert"]);
          }
        } else if ("wait" in step) {
          kinds.add("wait");
          expect(turn.note, scenario.id).toMatch(/^housekeeping ran: /);
        } else if ("chat_health" in step) {
          kinds.add("chat_health");
          expect(turn.note, scenario.id).toBe(
            `the texting provider's word on the chat, ${step.chat_health}, was recorded`,
          );
          expect(turn.texts, scenario.id).toEqual([]);
        } else if ("pass_payment" in step) {
          kinds.add("pass_payment");
          expect(turn.note, scenario.id).toMatch(/the route answered 200$/);
          // Paid: the live text, and then the plan of first emails with its link (or the text that
          // no dealer can be emailed), both code's (docs/pass.md, "The plan and the one approval").
          expect(
            turn.texts.map((text) => text.by),
            scenario.id,
          ).toEqual(step.pass_payment === "paid" ? ["code", "code"] : []);
        } else if ("approve_plan" in step) {
          kinds.add("approve_plan");
          // The tap releases the plan: no run, nothing to the buyer, nothing to a dealer yet.
          expect(turn.note, scenario.id).toMatch(
            /^the buyer tapped the plan's link and the page answered 200; the plan is released$/,
          );
          expect(turn.runs, scenario.id).toEqual([]);
          expect(turn.texts, scenario.id).toEqual([]);
        } else if ("dealer_emailed" in step) {
          kinds.add("dealer_emailed");
          // Recorded by the eval as the outbox would leave it: no run, and no text to the buyer.
          expect(turn.note, scenario.id).toBe(
            "one email to a dealer was recorded as sent in a thread of the buyer's",
          );
          expect(turn.runs, scenario.id).toEqual([]);
          expect(turn.texts, scenario.id).toEqual([]);
        } else if ("dealer_email" in step) {
          kinds.add("dealer_email");
          expect(turn.note, scenario.id).toMatch(/^a dealer's email came in \(accepted\)/);
          // A stranger's mail starts no run; the dealer's starts one dealer's run, which writes
          // to nobody with the stand-in.
          if (step.dealer_email.from === "stranger") {
            expect(turn.runs, scenario.id).toEqual([]);
            expect(turn.note, scenario.id).toContain("no run started");
          } else {
            expect(
              turn.runs.map((run) => run.trust),
              scenario.id,
            ).toEqual(["dealer"]);
          }
          expect(turn.note, scenario.id).toContain("nothing went to the dealer");
        } else if ("dealer_thread" in step) {
          kinds.add("dealer_thread");
          // Seeded as the owner as a dealer's run leaves a thread: no run, nothing to anyone. A
          // quote given in the email's own words is read by code and passes.
          expect(turn.note, scenario.id).toMatch(/^a thread with .+ was (seeded|opened)/);
          if ((step.dealer_thread as { quote?: unknown }).quote) {
            expect(turn.note, scenario.id).toContain(
              "the thread's: full_quote; its quote, recorded: read amounts_in_text, itemised true, adds up true",
            );
          }
          expect(turn.runs, scenario.id).toEqual([]);
          expect(turn.texts, scenario.id).toEqual([]);
        } else {
          kinds.add("payment");
          expect(turn.note, scenario.id).toMatch(/the route answered 200$/);
          expect(
            turn.texts.map((text) => text.by),
            scenario.id,
          ).toEqual(["code"]);
        }
      }
    }
    expect([...kinds].sort()).toEqual(
      [
        "approve_plan",
        "buyer",
        "chat_health",
        "check",
        "dealer_emailed",
        "dealer_email",
        "dealer_thread",
        "outside_report",
        "pass_payment",
        "payment",
        "rapid",
        "wait",
      ].sort(),
    );
    // The stand-in saved searches, and a check sent the buyer an alert: code's cards and the
    // stand-in's message.
    const checks = result.scenarios.flatMap((scenario) =>
      scenario.turns.filter((turn) => "check" in turn.step),
    );
    expect(checks.some((turn) => turn.texts.some((text) => text.by === "code and model"))).toBe(
      true,
    );
    const report = readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8");
    expect(report).toContain("A dry run.");
    expect(report).toContain(
      "**[The buyer's next check time comes, and the scheduled check runs]**",
    );
    expect(report).toContain("code wrote the cards, the model the message");
    for (const scenario of file.scenarios) {
      expect(report).toContain(`#### ${scenario.id} / ${DRY}`);
    }
    expect(lines.at(-1)).toMatch(/Nothing was spent/);
  }, 900_000);

  it("starts each scenario with its buyer already made, so a report can come before any text", async () => {
    const { out, deps } = setUp(undefined, {});
    const scenarios = scenariosFile(out, [
      { outside_report: { source: "A dealer", summary: "The car is still for sale." } },
      { buyer: "hi" },
    ]);
    const outcome = await runEval(
      ["--dry-run", "--profiles", DRY, "--scenarios-file", scenarios, "--out", out],
      deps,
    );
    expect(outcome.exitCode).toBe(0);
    const [scenario] = readResult(outcome.outDir, DRY).scenarios;
    expect(scenario?.turns[0]?.skipped).toBeUndefined();
    expect(scenario?.turns[0]?.runs[0]?.trust).toBe("third_party");
    // Sign-up is required, and the buyer's text is not turned away: they are signed up.
    expect(scenario?.turns[1]?.runs).toHaveLength(1);
    expect(scenario?.turns[1]?.texts.map((text) => text.by)).toEqual(["model"]);
  }, 120_000);

  it("opens every thread with the buyer's sign-up text, which code answers alone, and reports it once for each profile", async () => {
    const { out, deps } = setUp(undefined, {});
    const scenarios = join(out, "two-scenarios.json");
    writeFileSync(
      scenarios,
      JSON.stringify({
        clock: "2026-11-16T10:00:00-05:00",
        buyer_number: "+12015550111",
        scenarios: [
          { id: "first", purpose: "A test.", good: "It works.", steps: [{ buyer: "hi" }] },
          { id: "second", purpose: "A test.", good: "It works.", steps: [{ buyer: "hello" }] },
        ],
      }),
    );
    const profiles = [DRY, "terra-medium"];
    const outcome = await runEval(
      ["--dry-run", "--profiles", profiles.join(","), "--scenarios-file", scenarios, "--out", out],
      deps,
    );
    expect(outcome.exitCode).toBe(0);
    for (const profile of profiles) {
      const result = readResult(outcome.outDir, profile);
      expect(result.scenarios.map((scenario) => scenario.id)).toEqual(["first", "second"]);
      for (const scenario of result.scenarios) {
        // As stored: the code is replaced by the router's marker before anything keeps it.
        expect(scenario.opening?.step).toEqual({ buyer: signUpText(SIGNUP_CODE_REMOVED) });
        expect(scenario.opening?.texts).toEqual([{ by: "code", body: WELCOME_TEXT }]);
        expect(scenario.opening?.runs).toEqual([]);
        expect(scenario.opening?.leftOpen).toEqual([]);
        expect(scenario.opening && openingWentOtherwise(scenario.opening)).toBe(false);
        // The scenario's own first step is the buyer's second text, and gets no welcome.
        expect(scenario.turns[0]?.texts.map((text) => text.body)).not.toContain(WELCOME_TEXT);
      }
    }
    const report = readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8");
    const [, opens = ""] = report.split("## How every thread opens");
    const section = opens.split("## Totals")[0] ?? "";
    expect(report.split("## How every thread opens")).toHaveLength(2);
    // One block for each profile, in order, each shown once and saying all its scenarios agree.
    expect(section.indexOf(`#### ${DRY}\n`)).toBeGreaterThan(-1);
    expect(section.indexOf("#### terra-medium\n")).toBeGreaterThan(
      section.indexOf(`#### ${DRY}\n`),
    );
    expect(section).toContain("not the claim of a live code");
    const blocks = section.split(/^#### /m).slice(1);
    expect(blocks.map((block) => block.split("\n")[0])).toEqual(profiles);
    for (const block of blocks) {
      // Each profile's block shows the buyer's text and the welcome once, and says that both
      // of its scenarios went that way.
      expect(block.split(`> ${signUpText(SIGNUP_CODE_REMOVED)}`)).toHaveLength(2);
      expect(block.split(`**Ambaron (code wrote):**\n\n> ${WELCOME_TEXT}`)).toHaveLength(2);
      expect(block.split("*The same in all 2 scenarios, with no model run.*")).toHaveLength(2);
    }
    // And the conversations show no opening of their own: none went otherwise.
    expect(report).not.toContain("The opening went otherwise");
  }, 900_000);

  it("names an opening whose fixed texts differ from the rest, and shows it in full", () => {
    const openingWith = (texts: string[]) => ({
      step: { buyer: signUpText(SIGNUP_CODE_REMOVED) },
      wallMs: 5,
      texts: texts.map((body) => ({ by: "code" as const, body })),
      runs: [],
      leftOpen: [],
      calls: [],
    });
    const scenario = (id: string, texts: string[]) => ({
      id,
      purpose: "A test.",
      good: "It works.",
      clock: "2026-11-16T15:00:00.000Z",
      ended: "finished",
      opening: openingWith(texts),
      turns: [],
    });
    const result: ProfileResult = {
      profile: DRY,
      settings: {},
      resolved: {},
      dryRun: true,
      scenarios: [
        scenario("usual-1", [WELCOME_TEXT]),
        scenario("other", ["A different fixed text."]),
        scenario("usual-2", [WELCOME_TEXT]),
        scenario("extra", [WELCOME_TEXT, "One more fixed text."]),
      ],
    };
    const report = renderReport([result], ["A test."]);
    const [, opens = ""] = report.split("## How every thread opens");
    const section = opens.split("## Totals")[0] ?? "";
    // The welcome most of them share is the one shown, and the others are named.
    expect(section).toContain(`**Ambaron (code wrote):**\n\n> ${WELCOME_TEXT}`);
    expect(section).not.toContain("*The same in all");
    expect(section).toContain("It went as shown in 2 scenarios.");
    expect(section).toContain("`other` (code answered it alone, but");
    expect(section).toContain("`extra` (code answered it alone, but");
    // And each is shown in full under its conversation.
    const otherBlock = report.split(`#### other / ${DRY}`)[1]?.split("###")[0] ?? "";
    expect(otherBlock).toContain("The opening went otherwise than the one shown for this profile");
    expect(otherBlock).toContain("> A different fixed text.");
    const extraBlock = report.split(`#### extra / ${DRY}`)[1]?.split("###")[0] ?? "";
    expect(extraBlock).toContain("> One more fixed text.");
    const usualBlock = report.split(`#### usual-1 / ${DRY}`)[1]?.split("###")[0] ?? "";
    expect(usualBlock).not.toContain("The opening went otherwise");
  });

  it("counts and reports an opening that ran a model, with its replies labelled as the model's", () => {
    const run = {
      eventType: "message.received",
      model: "gpt-6.1-terra",
      trust: "customer",
      outcome: "reply_to_customer",
      modelCalls: 1,
      usage: { inputTokens: 100, outputTokens: 10 },
      steps: [
        {
          kind: "model" as const,
          model: "gpt-6.1-terra",
          text: null,
          toolCalls: [{ name: "reply_to_customer", arguments: '{"text":"Hello from a model."}' }],
        },
      ],
    };
    const opening = {
      step: { buyer: signUpText(SIGNUP_CODE_REMOVED) },
      wallMs: 5,
      texts: [{ by: "model" as const, body: "Hello from a model." }],
      runs: [run],
      leftOpen: [],
      calls: [],
    };
    const result: ProfileResult = {
      profile: DRY,
      settings: {},
      resolved: {},
      dryRun: true,
      scenarios: [
        {
          id: "odd",
          purpose: "A test.",
          good: "It works.",
          clock: "2026-11-16T15:00:00.000Z",
          ended: "finished",
          opening,
          turns: [],
        },
      ],
    };
    expect(openingWentOtherwise(opening)).toBe(true);
    const totals = totalsOf(result);
    expect(totals.runs).toBe(1);
    expect(totals.modelCalls).toBe(1);
    expect(totals.inputTokens).toBe(100);
    const report = renderReport([result], ["A test."]);
    expect(report).toContain("It went otherwise in `odd` (it ran a model: 1 run");
    expect(report).toContain("**The opening went otherwise than the one shown for this profile:**");
    expect(report).toContain("**Ambaron (the model wrote):**\n\n> Hello from a model.");
    expect(report).not.toContain("*The same in all");
  });

  it("carries a report from outside through the app", async () => {
    // A scripted model that keeps a task on the buyer's text and passes the report's news on.
    const started = (request: ModelRequest) =>
      withoutSentLine(
        [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "",
      );
    const tools = (request: ModelRequest) =>
      request.messages.flatMap((message) =>
        message.role === "tool" ? [JSON.parse(message.content) as Record<string, unknown>] : [],
      );
    const one = (name: string, args: Record<string, unknown>) => ({
      toolCalls: [
        { id: `c_${Math.random().toString(36).slice(2)}`, name, arguments: JSON.stringify(args) },
      ],
    });
    const model = new ScriptedModel((request) => {
      const said = started(request);
      const outputs = tools(request);
      if (said.startsWith("[This is a report from outside")) {
        return outputs.length === 0
          ? one("reply_to_customer", { text: "They say it is still for sale.", finished: false })
          : { toolCalls: [] };
      }
      if (said.includes("bayside")) {
        return outputs.length === 0
          ? one("create_task", { title: "Watch for news from Bayside Motors" })
          : { toolCalls: [] };
      }
      return { toolCalls: [] };
    });
    const { out, deps } = setUp(undefined, {});
    const scenarios = scenariosFile(out, [
      { buyer: "let me know when bayside motors writes back about the CR-V" },
      {
        outside_report: {
          source: "Bayside Motors",
          summary: "The CR-V is still for sale.",
        },
      },
    ]);
    const outcome = await runEval(
      ["--dry-run", "--profiles", DRY, "--scenarios-file", scenarios, "--out", out],
      { ...deps, standIn: model },
    );
    expect(outcome.exitCode).toBe(0);
    const whole = readResult(outcome.outDir, DRY);
    const [scenario] = whole.scenarios;
    // Every run of the scripted model ends on an answer with no tool call and no text.
    const totals = totalsOf(whole);
    expect(totals.emptyAnswers).toBe(totals.runs);
    expect(totals.switches).toBe(0);
    expect(totals.byModel["gpt-6.1-terra"]?.calls).toBe(totals.modelCalls);

    expect(scenario?.turns[0]?.runs[0]?.outcome).toContain("create_task");
    const reported = scenario?.turns[1];
    expect(reported?.skipped).toBeUndefined();
    expect(reported?.note).toContain("Bayside Motors");
    expect(reported?.runs[0]).toMatchObject({
      trust: "third_party",
      model: "gpt-6.1-terra",
      eventType: "outside.report",
    });
    expect(reported?.texts).toEqual([{ by: "model", body: "They say it is still for sale." }]);
    const report = readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8");
    expect(report).toContain("**[A report from outside: Bayside Motors]** Its words:");
  }, 120_000);
});

describe("the eval's steps", () => {
  /** One scenario of these steps, run dry with the eval's own stand-in model. */
  async function dryRun(steps: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
    const { out, lines, deps } = setUp(undefined, {});
    const outcome = await runEval(
      [
        "--dry-run",
        "--profiles",
        DRY,
        "--scenarios-file",
        scenariosFile(out, steps, extra),
        "--out",
        out,
      ],
      deps,
    );
    const scenario =
      outcome.exitCode === 0 ? readResult(outcome.outDir, DRY).scenarios[0] : undefined;
    return { outcome, lines, scenario };
  }

  const SEARCH = { buyer: "Looking for a Honda CR-V near 33101 under 30k" };

  it("check: moves to the next check time, changes the listings, and runs the check and its alert", async () => {
    const { outcome, scenario } = await dryRun([
      SEARCH,
      {
        check: {
          add: [car("crv-new")],
          price: [{ car: "shown-1", down_by: 1000 }],
          remove: ["shown-2"],
        },
      },
    ]);
    expect(outcome.exitCode).toBe(0);
    expect(scenario?.ended).toBe("finished");
    const checked = scenario?.turns[1];
    // Saved on Monday morning, so the free plan's first check is Tuesday at about 9:00.
    expect(checked?.note).toMatch(
      /^the check ran at Tuesday 9:[0-2]\d AM on the buyer's clock: 1 searches checked, 1 with news, 0 held, 0 failed; /,
    );
    expect(checked?.note).toMatch(/shown-1 \(\d{4} Honda CR-V\) went from \$\d+ to \$\d+/);
    expect(checked?.note).toMatch(/shown-2 \(\d{4} Honda CR-V\) was taken off sale/);
    // Taken off sale is reported by this very check, as the one-line card of a car that is gone.
    expect(JSON.stringify(checked?.texts)).toContain("is no longer listed.");
    // The alert run, on the profile's alerts model, at the alert level.
    expect(checked?.runs).toHaveLength(1);
    expect(checked?.runs[0]).toMatchObject({
      eventType: "search.found",
      trust: "alert",
      model: "gpt-6.1-terra",
    });
    expect(checked?.runs[0]?.steps[0]?.toolCalls?.map((call) => call.name)).toEqual(["send_alert"]);
    expect(checked?.texts).toHaveLength(1);
    expect(checked?.texts[0]?.by).toBe("code and model");
    expect(checked?.texts[0]?.body).toMatch(/These look like a good fit for your search\.$/);
    const report = readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8");
    expect(report).toContain(
      "- listed: `crv-new`: 2023 Honda CR-V EX, Blue, AWD, 21400 miles, $28400",
    );
    expect(report).toContain("- price of `shown-1`: down by $1000");
    expect(report).toContain("- taken off sale: `shown-2`");
  }, 120_000);

  it("check: with no running search, moves the clock a day and raises nothing", async () => {
    const { scenario } = await dryRun([{ buyer: "hey" }, { check: { add: [car("crv-new")] } }]);
    const checked = scenario?.turns[1];
    expect(checked?.note).toContain("0 searches checked");
    expect(checked?.note).toContain("the buyer had no running search, so the clock moved on a day");
    expect(checked?.runs).toEqual([]);
    expect(checked?.texts).toEqual([]);
  }, 120_000);

  it("check: a car's label given twice, or named before any step added it, is refused before anything runs", async () => {
    for (const steps of [
      [SEARCH, { check: { remove: ["crv-new"] } }],
      [SEARCH, { check: { add: [car("crv-new"), car("crv-new")] } }],
      [SEARCH, { check: { add: [car("shown-1")] } }],
      [SEARCH, { check: { price: [{ car: "shown-1", down_by: 100, to: 100 }] } }],
    ]) {
      const { outcome, lines } = await dryRun(steps);
      expect(outcome.exitCode, JSON.stringify(steps)).toBe(2);
      expect(lines.join("\n")).toMatch(
        /names a car no earlier step added|not in the expected shape/,
      );
    }
  }, 120_000);

  it("wait: moves the clock by hours or days and runs housekeeping, which asks an idle buyer once", async () => {
    const { outcome, scenario } = await dryRun([
      SEARCH,
      { wait: { hours: 3 } },
      { wait: { days: 22 } },
    ]);
    expect(outcome.exitCode).toBe(0);
    const [, hours, days] = scenario?.turns ?? [];
    // Three hours on, nothing is due: the first check is tomorrow morning.
    expect(hours?.note).toBe(
      "housekeeping ran: 0 timers written, 0 timers raised, 0 searches checked, 0 with news",
    );
    expect(hours?.texts).toEqual([]);
    // Twenty-two days on, the search is checked and the buyer, quiet for longer than the
    // setting's three weeks, gets code's fixed question.
    expect(days?.note).toBe(
      "housekeeping ran: 1 timers written, 1 timers raised, 1 searches checked, 0 with news",
    );
    expect(days?.texts.map((text) => text.by)).toEqual(["code"]);
    expect(days?.runs).toEqual([]);
    const report = readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8");
    expect(report).toContain("**[The clock moves on 3 hours, then housekeeping runs]**");
    expect(report).toContain("**[The clock moves on 22 days, then housekeeping runs]**");
    // A wait of neither is refused.
    const { outcome: refused } = await dryRun([{ wait: {} }]);
    expect(refused.exitCode).toBe(2);
  }, 120_000);

  it("payment: the provider's signed delivery goes through the webhook, and code texts the change", async () => {
    const { outcome, scenario } = await dryRun([
      { buyer: "hey" },
      { payment: "paid" },
      { payment: "cancelled" },
    ]);
    expect(outcome.exitCode).toBe(0);
    const [, paid, cancelled] = scenario?.turns ?? [];
    expect(paid?.note).toBe(
      "the payment provider's webhook said the buyer paid for a plan, and the route answered 200",
    );
    expect(paid?.texts).toEqual([{ by: "code", body: nowPaidText("owner_small") }]);
    expect(paid?.runs).toEqual([]);
    expect(cancelled?.note).toBe(
      "the payment provider's webhook said the buyer cancelled their plan, and the route answered 200",
    );
    expect(cancelled?.texts).toEqual([
      {
        by: "code",
        body: backToFreeText(PLAN_SETTINGS, {
          active: 0,
          paused: 0,
          running: 0,
          alertsBy: "none",
          stillTexts: undefined,
          ended: true,
        }),
      },
    ]);
    const report = readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8");
    expect(report).toContain("**[The payment provider reports that the buyer paid for a plan]**");
    expect(report).toContain("**[The payment provider reports that the buyer's plan has ended]**");
  }, 120_000);

  it("payment: a scenario on a paid plan starts with the provider's ids on record, so the account page's link can be sent", async () => {
    const { outcome, scenario } = await dryRun(
      [{ buyer: "hey" }, { buyer: "I want to cancel my plan" }, { payment: "cancelled" }],
      { plan: "owner_small" },
    );
    expect(outcome.exitCode).toBe(0);
    const [, asked, cancelled] = scenario?.turns ?? [];
    expect(asked?.runs[0]?.steps.map((step) => step.toolName ?? null)).toContain("manage_plan");
    expect(asked?.texts.at(-1)).toMatchObject({ by: "code" });
    // The eval reads a text as the stand-in line got it, so the sign-in link is in it: a link into
    // the eval's own throwaway database, as the stand-in's checkout address is.
    expect(asked?.texts.at(-1)?.body).toMatch(
      /^You can change your card or cancel your plan on your account page\. Sign in here: \S+\/sign-in-link\/[\w-]{43} The link works once and expires in 10 minutes\.$/,
    );
    expect(cancelled?.texts).toEqual([
      {
        by: "code",
        body: backToFreeText(PLAN_SETTINGS, {
          active: 0,
          paused: 0,
          running: 0,
          alertsBy: "none",
          stillTexts: undefined,
          ended: true,
        }),
      },
    ]);
  }, 120_000);

  it("rapid: hands in every text before any is run, and the queue runs each in order", async () => {
    const asked: string[] = [];
    const model = new ScriptedModel((request) => {
      const last = lastSaid(request);
      if (last?.role === "tool") {
        return { toolCalls: [] };
      }
      const said = last?.role === "user" ? withoutSentLine(last.content) : "";
      asked.push(said);
      return {
        toolCalls: [
          {
            id: `c_${asked.length}`,
            name: "reply_to_customer",
            arguments: JSON.stringify({ text: `About ${said}.`, finished: true }),
          },
        ],
      };
    });
    const { out, deps } = setUp(undefined, {});
    const outcome = await runEval(
      [
        "--dry-run",
        "--profiles",
        DRY,
        "--scenarios-file",
        scenariosFile(out, [{ rapid: ["one", "two", "three"], gap_seconds: 2 }]),
        "--out",
        out,
      ],
      { ...deps, standIn: model },
    );
    expect(outcome.exitCode).toBe(0);
    const [turn] = readResult(outcome.outDir, DRY).scenarios[0]?.turns ?? [];
    expect(turn?.note).toBe("3 texts came in 2 seconds apart, all before any was run");
    expect(turn?.runs.map((run) => [run.eventType, run.trust])).toEqual([
      ["message.received", "customer"],
      ["message.received", "customer"],
      ["message.received", "customer"],
    ]);
    expect(asked).toEqual(["one", "two", "three"]);
    expect(turn?.texts.map((text) => text.body)).toEqual([
      "About one.",
      "About two.",
      "About three.",
    ]);
    const report = readFileSync(join(outcome.outDir ?? "", "report.md"), "utf8");
    expect(report).toContain(
      "**Buyer, 3 texts 2 seconds apart, handed in before any was run:**\n\n> one\n\n> two\n\n> three",
    );
  }, 120_000);

  it("rapid: a buyer past the month's allowance gets code's one line and no model run", async () => {
    // Every buyer has the paid allowance (TEXTS_PER_MONTH_PAID and TEXTS_GRACE_PAID, 150 and 20
    // by default), so a buyer past it has used more than 170.
    const { outcome, scenario } = await dryRun([{ rapid: ["one", "two", "three"] }], {
      texts_used: 175,
    });
    expect(outcome.exitCode).toBe(0);
    const [turn] = scenario?.turns ?? [];
    expect(turn?.runs).toEqual([]);
    // The past-the-allowance line goes at most once a day, so three texts get one.
    expect(turn?.texts).toHaveLength(1);
    expect(turn?.texts[0]?.by).toBe("code");
  }, 120_000);
});

describe("the folder the scenarios are read from", () => {
  const scenario = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    purpose: "A test.",
    good: "It works.",
    ...extra,
    steps: [{ buyer: "hi" }],
  });
  const fileOf = (scenarios: unknown[], extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      clock: "2026-11-16T10:00:00-05:00",
      buyer_number: "+12015550111",
      ...extra,
      scenarios,
    });
  const folderWith = (files: Record<string, string>) => {
    const folder = mkdtempSync(join(tmpdir(), "ambaron-eval-scenarios-"));
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(folder, name), text);
    }
    return folder;
  };

  it("is scripts/eval-scenarios, whose first file holds the first build's scenarios", () => {
    expect(SCENARIOS_FOLDER).toBe("eval-scenarios");
    const folder = join(repoRoot, "scripts", SCENARIOS_FOLDER);
    const names = readdirSync(folder).sort();
    expect(names[0]).toBe("10-watch.json");
    const read = readScenarioFolder(folder, undefined);
    const alone = readScenarios(
      JSON.parse(readFileSync(join(folder, "10-watch.json"), "utf8")),
      undefined,
    );
    // While it is the only file, the folder reads exactly as that file does.
    if (names.length === 1) {
      expect(read).toEqual(alone);
    }
    expect(read.scenarios.slice(0, alone.scenarios.length)).toEqual(alone.scenarios);
    expect(read.clock).toBe(alone.clock);
  });

  it("reads every file in the order of their names, and leaves other files alone", () => {
    const folder = folderWith({
      "20-features.json": fileOf(
        [scenario("c"), scenario("d", { clock: "2026-12-02T09:00:00-05:00" })],
        { clock: "2026-12-01T09:00:00-05:00", about: "Not read: the first file's is." },
      ),
      "10-watch.json": fileOf([scenario("a"), scenario("b")], { about: "The first." }),
      "notes.txt": "not a scenarios file",
    });
    const read = readScenarioFolder(folder, undefined);
    expect(read.about).toBe("The first.");
    expect(read.clock).toBe("2026-11-16T10:00:00-05:00");
    expect(read.scenarios.map((each) => [each.id, each.clock])).toEqual([
      ["a", undefined],
      ["b", undefined],
      // A later file's scenario with no clock of its own starts at its file's clock.
      ["c", "2026-12-01T09:00:00-05:00"],
      ["d", "2026-12-02T09:00:00-05:00"],
    ]);
    expect(readScenarioFolder(folder, ["d", "a"]).scenarios.map((each) => each.id)).toEqual([
      "a",
      "d",
    ]);
  });

  it("refuses two files that share a scenario's id, or name another buyer's number", () => {
    expect(() =>
      readScenarioFolder(
        folderWith({ "10-a.json": fileOf([scenario("a")]), "20-b.json": fileOf([scenario("a")]) }),
        undefined,
      ),
    ).toThrow("two scenarios share an id");
    expect(() =>
      readScenarioFolder(
        folderWith({
          "10-a.json": fileOf([scenario("a")]),
          "20-b.json": fileOf([scenario("b")], { buyer_number: "+12015550199" }),
        }),
        undefined,
      ),
    ).toThrow("the scenarios file 20-b.json names another buyer's number than 10-a.json");
  });

  it("names the file that cannot be read or is not in the shape, and refuses an empty folder", () => {
    expect(() =>
      readScenarioFolder(
        folderWith({ "10-a.json": fileOf([scenario("a")]), "20-b.json": "{" }),
        undefined,
      ),
    ).toThrow("the scenarios file 20-b.json could not be read as JSON");
    expect(() =>
      readScenarioFolder(
        folderWith({ "10-a.json": fileOf([scenario("a")]), "20-b.json": fileOf([]) }),
        undefined,
      ),
    ).toThrow("the scenarios file 20-b.json is not in the expected shape (first at: scenarios)");
    expect(() => readScenarioFolder(folderWith({ "notes.txt": "x" }), undefined)).toThrow(
      "the scenarios folder holds no scenarios file",
    );
    expect(() => readScenarioFolder(join(tmpdir(), "ambaron-no-such-folder-x"), undefined)).toThrow(
      "the scenarios folder could not be read",
    );
  });
});
