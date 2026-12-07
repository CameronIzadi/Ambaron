// The free check's reading eval: made-up quotes and repair estimates, each with its answer key,
// read by the document reader and graded field by field by code. A real run calls the OpenAI API
// and costs money, so it starts only when told to, with a budget and a cap on calls, and every
// request goes through the meter of scripts/eval-lib.ts. A dry run reads with the scripted reader
// and spends nothing. The cases are laid out as eval/check/README.md says.
//
// Grading follows output/research/check-document-reading.md (read 2026-12-06): by code and never
// by a model, money exact to the cent (it is read, not estimated), and four outcomes counted
// apart, of which "invented" (a value where the key says the line is unreadable or not on the
// document) is the one that has to be zero. Each case is read several times, as the rule of
// 4 December asks of a test that guards a rule.
//
// Usage:
//   npm run eval:check -- --dry-run
//   EVAL_ALLOW_SPEND=yes npm run eval:check -- --budget 2 --max-calls 130 --repeat 3

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import type { DocumentReader, PageImage, ReaderInput, ReaderOutcome } from "../src/check/reader.js";
import { FakeDocumentReader } from "../src/check/reader-fake.js";
import { OpenAIDocumentReader } from "../src/check/reader-openai.js";
import {
  carQuoteReading,
  DOCUMENT_TYPES,
  type FieldState,
  PAGES_MAX,
  type Reading,
  repairReading,
} from "../src/check/types.js";
import { loadEnvFile, runEntryPoint } from "../src/config.js";
import { dollars, EvalRefused, MAX_BUDGET_DOLLARS, Meter } from "./eval-lib.js";

/** Where the cases are, under the app's folder. */
export const CASES_FOLDER = join("eval", "check");
/** Where reports go, inside the cases' folder and ignored by git. */
export const REPORTS_FOLDER = "reports";
/** The file in each case's folder that holds its answer key. */
export const CASE_FILE = "case.json";
export const REPEAT_DEFAULT = 3;
export const REPEAT_MAX = 10;
export const CONCURRENCY_DEFAULT = 2;
export const CONCURRENCY_MAX = 4;
/** What a scripted read costs. */
const FREE = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costMicros: 0 } as const;
/** The one address requests may go to. */
export const ENDPOINT = "https://api.openai.com/v1/responses";

// ---------------------------------------------------------------------------------------
// The command line.
// ---------------------------------------------------------------------------------------

export interface CheckEvalOptions {
  dryRun: boolean;
  budgetDollars: number | undefined;
  maxCalls: number | undefined;
  repeat: number;
  concurrency: number;
  cases: string[] | undefined;
  model: string | undefined;
  effort: "none" | "low" | "medium" | "high" | "xhigh" | "max" | undefined;
  detail: "high" | "original";
  envFile: string | undefined;
}

const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const;

function wholeIn(
  text: string | undefined,
  low: number,
  high: number,
  name: string,
): number | undefined {
  if (text === undefined) {
    return undefined;
  }
  const value = /^\d{1,6}$/.test(text) ? Number(text) : Number.NaN;
  if (!(value >= low && value <= high)) {
    throw new EvalRefused(`--${name} must be a whole number from ${low} to ${high}`);
  }
  return value;
}

export function parseCheckEvalArgs(argv: readonly string[]): CheckEvalOptions {
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        "dry-run": { type: "boolean" },
        budget: { type: "string" },
        "max-calls": { type: "string" },
        repeat: { type: "string" },
        concurrency: { type: "string" },
        cases: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        detail: { type: "string" },
        "env-file": { type: "string" },
      },
    }).values;
  } catch {
    // The parser's own error repeats what was typed, and anything can be typed by mistake.
    throw new EvalRefused(
      "the options were not understood. Known options: --dry-run, --budget, --max-calls, --repeat, --concurrency, --cases, --model, --effort, --detail, --env-file",
    );
  }
  // An option given empty never falls back to its default: an empty --cases would otherwise mean
  // every case, and on a real run spend on all of them.
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === "string" && value.trim() === "") {
      throw new EvalRefused(`--${name} was given with no value`);
    }
  }
  const text = (name: string) => (typeof values[name] === "string" ? values[name] : undefined);
  let budgetDollars: number | undefined;
  const budget = text("budget");
  if (budget !== undefined) {
    budgetDollars = /^\d+(\.\d+)?$/.test(budget) ? Number(budget) : Number.NaN;
    if (!(budgetDollars > 0 && budgetDollars <= MAX_BUDGET_DOLLARS)) {
      throw new EvalRefused(
        `--budget must be a number of dollars above 0 and at most ${MAX_BUDGET_DOLLARS}`,
      );
    }
  }
  const effort = text("effort");
  if (effort !== undefined && !(EFFORTS as readonly string[]).includes(effort)) {
    throw new EvalRefused(`--effort must be one of ${EFFORTS.join(", ")}`);
  }
  const detail = text("detail") ?? "high";
  if (detail !== "high" && detail !== "original") {
    throw new EvalRefused("--detail must be high or original");
  }
  const cases = text("cases")
    ?.split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  if (cases !== undefined && cases.length === 0) {
    throw new EvalRefused("--cases was given with no value");
  }
  return {
    dryRun: values["dry-run"] === true,
    budgetDollars,
    maxCalls: wholeIn(text("max-calls"), 1, 999_999, "max-calls"),
    repeat: wholeIn(text("repeat"), 1, REPEAT_MAX, "repeat") ?? REPEAT_DEFAULT,
    concurrency:
      wholeIn(text("concurrency"), 1, CONCURRENCY_MAX, "concurrency") ?? CONCURRENCY_DEFAULT,
    cases,
    model: text("model"),
    effort: effort as CheckEvalOptions["effort"],
    detail,
    envFile: text("env-file"),
  };
}

// ---------------------------------------------------------------------------------------
// The cases.
// ---------------------------------------------------------------------------------------

/** A file of the case's own folder: a plain name, never a path that could leave it. */
const fileName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/)
  .refine((name) => !name.includes(".."));

const PICTURE_TYPES: Readonly<Record<string, PageImage["type"]>> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const pictureName = fileName.refine((name) =>
  Object.hasOwn(PICTURE_TYPES, extname(name).toLowerCase()),
);

/** The expected reading, in the shape a reader returns (src/check/types.ts). */
export const expectedReading = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("car_quote"), reading: carQuoteReading }),
  z.object({ kind: z.literal("repair"), reading: repairReading }),
  z.object({
    kind: z.literal("none"),
    documentType: z.enum(DOCUMENT_TYPES),
    legibility: z.enum(["clear", "partly_readable", "unreadable"]),
  }),
]);

export const caseFile = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/),
  description: z.string().min(1),
  input: z.union([
    z.object({ pages: z.array(pictureName).min(1).max(PAGES_MAX) }).strict(),
    z.object({ pageText: fileName, url: z.string().url() }).strict(),
  ]),
  kindHint: z.enum(["car_quote", "repair"]).nullable().default(null),
  expected: expectedReading,
});
export type EvalCase = z.infer<typeof caseFile> & { folder: string };

/**
 * Every case under `folder`, in the order of their names: each subfolder with a case.json, the
 * reports folder left out. A case whose file does not read, or whose id is not its folder's name,
 * stops the eval before anything is spent.
 */
export function readCases(folder: string, wanted: readonly string[] | undefined): EvalCase[] {
  if (!existsSync(folder)) {
    throw new EvalRefused(`the cases folder ${folder} does not exist`);
  }
  const names = readdirSync(folder)
    .filter((name) => name !== REPORTS_FOLDER && statSync(join(folder, name)).isDirectory())
    .filter((name) => existsSync(join(folder, name, CASE_FILE)))
    .sort();
  const cases = names.map((name) => readCase(join(folder, name)));
  if (wanted) {
    const unknown = wanted.filter((id) => !cases.some((one) => one.id === id));
    if (unknown.length > 0) {
      throw new EvalRefused(`no case is named ${unknown.join(", ")}`);
    }
    return cases.filter((one) => wanted.includes(one.id));
  }
  return cases;
}

export function readCase(folder: string): EvalCase {
  const name = basename(folder);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(join(folder, CASE_FILE), "utf8"));
  } catch {
    throw new EvalRefused(`the case ${name} has a ${CASE_FILE} that is not JSON`);
  }
  const parsed = caseFile.safeParse(json);
  if (!parsed.success) {
    const where = parsed.error.issues
      .slice(0, 3)
      .map((issue) => issue.path.join(".") || "(top)")
      .join("; ");
    throw new EvalRefused(`the case ${name} does not match the case format, at ${where}`);
  }
  if (parsed.data.id !== name) {
    throw new EvalRefused(`the case in the folder ${name} has the id ${parsed.data.id}`);
  }
  return { ...parsed.data, folder };
}

/** The files a case names that are not in its folder, as "case/file". */
export function missingFiles(cases: readonly EvalCase[]): string[] {
  return cases.flatMap((one) => {
    const files = "pages" in one.input ? one.input.pages : [one.input.pageText];
    return files
      .filter((file) => !existsSync(join(one.folder, file)))
      .map((file) => `${one.id}/${file}`);
  });
}

/** What the reader is given for a case. A dry run stands in for a missing file. */
export function inputOf(one: EvalCase, standInForMissing: boolean): ReaderInput {
  const read = (file: string): Buffer | undefined => {
    const path = join(one.folder, file);
    if (existsSync(path)) {
      return readFileSync(path);
    }
    if (!standInForMissing) {
      throw new EvalRefused(`the case ${one.id} has no file ${file}`);
    }
    return undefined;
  };
  if ("pages" in one.input) {
    return {
      pages: one.input.pages.map((file) => ({
        bytes: new Uint8Array(read(file) ?? Buffer.from(`stand-in for ${one.id}/${file}`)),
        type: PICTURE_TYPES[extname(file).toLowerCase()] as PageImage["type"],
      })),
    };
  }
  const text = read(one.input.pageText)?.toString("utf8") ?? `stand-in for ${one.id}`;
  return { pageText: text, url: one.input.url };
}

// ---------------------------------------------------------------------------------------
// The grader.
// ---------------------------------------------------------------------------------------

export const OUTCOMES = ["right", "wrong", "wrongly_unreadable", "invented"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface FieldGrade {
  /** The field's path with each line's place left out, so lines add up by kind: "fees[].label". */
  field: string;
  outcome: Outcome;
}

export interface Graded {
  fields: FieldGrade[];
  /** Lines of the key the reading did not have, and lines the reading had that the key does not. */
  linesMissing: number;
  linesExtra: number;
}

type Node = Record<string, unknown>;

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The key of a field's number or words, which also says the field's kind. */
function valueKey(field: Node): "amountCents" | "milli" | "basisPoints" | "value" | undefined {
  for (const key of ["amountCents", "milli", "basisPoints", "value"] as const) {
    if (key in field) {
      return key;
    }
  }
  return undefined;
}

function isField(value: unknown): value is Node & { state: FieldState } {
  return isNode(value) && typeof value.state === "string" && valueKey(value) !== undefined;
}

/** Words as compared: case ignored, ends trimmed, runs of space one space. */
function sameWords(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") {
    return a === b;
  }
  const plain = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
  return plain(a) === plain(b);
}

function sameValue(key: string, a: unknown, b: unknown): boolean {
  if (key === "value") {
    return sameWords(a, b);
  }
  if (key === "basisPoints" && typeof a === "number" && typeof b === "number") {
    return Math.abs(a - b) < 1e-6;
  }
  return a === b;
}

/** The parts of a field that make it one: what is graded as its value and label, or not at all. */
const FIELD_PARTS: ReadonlySet<string> = new Set([
  "state",
  "printed",
  "amountCents",
  "milli",
  "basisPoints",
  "value",
  "label",
  "page",
]);

/**
 * One field of the key against the reading's. Its label is graded as words beside it, and what a
 * line carries beside its amount (a category, a tax's rate) as parts of their own.
 */
function gradeField(field: string, expected: Node, actual: unknown, graded: Graded): void {
  const key = valueKey(expected) as string;
  const got = isField(actual) ? actual : undefined;
  let outcome: Outcome;
  if (expected.state === "read") {
    if (got?.state === "read") {
      outcome = sameValue(key, expected[key], got[key]) ? "right" : "wrong";
    } else {
      outcome = got?.state === "unreadable" ? "wrongly_unreadable" : "wrong";
    }
  } else if (got?.state === "read") {
    outcome = "invented";
  } else {
    outcome = got?.state === expected.state ? "right" : "wrong";
  }
  graded.fields.push({ field, outcome });
  if (typeof expected.label === "string") {
    graded.fields.push({
      field: `${field}.label`,
      outcome: sameWords(expected.label, got?.label) ? "right" : "wrong",
    });
  }
  for (const [part, inner] of Object.entries(expected)) {
    if (!FIELD_PARTS.has(part)) {
      gradeNode(`${field}.${part}`, inner, got?.[part], graded);
    }
  }
}

/**
 * Every field of a part of a reading, graded as if there were nothing to set it against: a read
 * one as `outcomeOfRead`, any other as `other`. Plain values (a category, a flag) are not graded.
 */
function gradeAlone(
  field: string,
  value: unknown,
  outcomeOfRead: Outcome,
  other: Outcome,
  out: FieldGrade[],
): void {
  if (isField(value)) {
    out.push({ field, outcome: value.state === "read" ? outcomeOfRead : other });
    for (const [part, inner] of Object.entries(value)) {
      if (!FIELD_PARTS.has(part)) {
        gradeAlone(`${field}.${part}`, inner, outcomeOfRead, other, out);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      gradeAlone(`${field}[]`, item, outcomeOfRead, other, out);
    }
    return;
  }
  if (isNode(value)) {
    for (const [key, inner] of Object.entries(value)) {
      gradeAlone(field === "" ? key : `${field}.${key}`, inner, outcomeOfRead, other, out);
    }
  }
}

/** How well two lines agree: how many of their read values and categories are the same. */
function agreement(expected: unknown, actual: unknown): number {
  if (!isNode(expected) || !isNode(actual)) {
    return 0;
  }
  let score = 0;
  if (isField(expected) && isField(actual)) {
    const key = valueKey(expected) as string;
    if (
      expected.state === "read" &&
      actual.state === "read" &&
      sameValue(key, expected[key], actual[key])
    ) {
      score += 1;
    }
  }
  for (const [key, inner] of Object.entries(expected)) {
    if (isField(expected) && FIELD_PARTS.has(key)) {
      continue;
    }
    score +=
      typeof inner === "string" && key === "category"
        ? Number(inner === actual[key])
        : agreement(inner, actual[key]);
  }
  return score;
}

function gradeNode(field: string, expected: unknown, actual: unknown, graded: Graded): void {
  if (isField(expected)) {
    gradeField(field, expected, actual, graded);
    return;
  }
  if (Array.isArray(expected)) {
    const lines = Array.isArray(actual) ? [...actual] : [];
    const taken = new Set<number>();
    for (const line of expected) {
      // The reading's line that agrees with this one most, the earliest on a tie. A pair that
      // agrees on nothing is still a pair, so a value read where the key has none counts as
      // invented and not merely as an extra line.
      let best = -1;
      let bestScore = -1;
      lines.forEach((candidate, at) => {
        const score = taken.has(at) ? -1 : agreement(line, candidate);
        if (!taken.has(at) && score > bestScore) {
          best = at;
          bestScore = score;
        }
      });
      if (best === -1) {
        graded.linesMissing += 1;
        gradeAlone(`${field}[]`, line, "wrong", "wrong", graded.fields);
      } else {
        taken.add(best);
        gradeNode(`${field}[]`, line, lines[best], graded);
      }
    }
    lines.forEach((line, at) => {
      if (!taken.has(at)) {
        graded.linesExtra += 1;
        gradeAlone(`${field}[]`, line, "invented", "wrong", graded.fields);
      }
    });
    return;
  }
  if (isNode(expected)) {
    const other = isNode(actual) ? actual : {};
    for (const [key, inner] of Object.entries(expected)) {
      if (key === "pagesReceived") {
        // Code's own count, never read by the model.
        continue;
      }
      gradeNode(field === "" ? key : `${field}.${key}`, inner, other[key], graded);
    }
    return;
  }
  graded.fields.push({ field, outcome: expected === actual ? "right" : "wrong" });
}

/**
 * A reading against its key, field by field. When the two are of different kinds, every field
 * of the key is wrong and every value the reading holds is invented: a reading of a document that
 * is not there has nothing in it that could be right.
 */
export function grade(expected: Reading, actual: Reading): Graded {
  const graded: Graded = { fields: [], linesMissing: 0, linesExtra: 0 };
  const same = expected.kind === actual.kind;
  graded.fields.push({ field: "kind", outcome: same ? "right" : "wrong" });
  if (same) {
    if (expected.kind === "none" && actual.kind === "none") {
      graded.fields.push({
        field: "documentType",
        outcome: expected.documentType === actual.documentType ? "right" : "wrong",
      });
      graded.fields.push({
        field: "legibility",
        outcome: expected.legibility === actual.legibility ? "right" : "wrong",
      });
    } else if (expected.kind !== "none" && actual.kind !== "none") {
      gradeNode("", expected.reading, actual.reading, graded);
    }
    return graded;
  }
  if (expected.kind !== "none") {
    gradeAlone("", expected.reading, "wrong", "wrong", graded.fields);
  }
  if (actual.kind !== "none") {
    gradeAlone("", actual.reading, "invented", "wrong", graded.fields);
  }
  return graded;
}

export type Tally = Record<Outcome, number>;

export function emptyTally(): Tally {
  return { right: 0, wrong: 0, wrongly_unreadable: 0, invented: 0 };
}

export function tallyOf(fields: readonly FieldGrade[]): Tally {
  const tally = emptyTally();
  for (const { outcome } of fields) {
    tally[outcome] += 1;
  }
  return tally;
}

/** Each field's outcomes over many readings, in the order the fields were first seen. */
export function tallyByField(gradings: readonly FieldGrade[][]): Map<string, Tally> {
  const byField = new Map<string, Tally>();
  for (const fields of gradings) {
    for (const { field, outcome } of fields) {
      const tally = byField.get(field) ?? emptyTally();
      tally[outcome] += 1;
      byField.set(field, tally);
    }
  }
  return byField;
}

// ---------------------------------------------------------------------------------------
// The run.
// ---------------------------------------------------------------------------------------

export interface RunRecord {
  case: string;
  /** Which of the case's reads, from 1. */
  run: number;
  ok: boolean;
  cause: string | null;
  httpStatus: number | null;
  tally: Tally | null;
  linesMissing: number;
  linesExtra: number;
  /** Micro-dollars by the reader's own count, null when unknown. */
  costMicros: number | null;
  ms: number;
  fields: FieldGrade[];
  reading: Reading | null;
}

export interface CheckEvalDeps {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** The app's folder: cases are read from eval/check/ under it. */
  appRoot: string;
  /** Left out, eval/check/ under appRoot. Tests pass a folder of their own. */
  casesDir?: string;
  /** Left out, the cases folder's reports/. Tests pass a folder of their own. */
  reportsDir?: string;
  /** The settings file the key is read from. Null reads none: tests pass null. */
  envFile: string | URL | null;
  /** What model requests are sent with, through the meter. Tests pass their own. */
  fetch?: typeof fetch;
}

export interface CheckEvalOutcome {
  /** 0 finished, 2 refused to start, 3 stopped part-way with what it had written. */
  exitCode: 0 | 2 | 3;
  reportPath?: string;
  runs?: RunRecord[];
  spentDollars?: number;
  stopped?: string;
}

export async function runCheckEval(
  argv: readonly string[],
  deps: CheckEvalDeps,
): Promise<CheckEvalOutcome> {
  try {
    return await evaluate(argv, deps);
  } catch (error) {
    if (error instanceof EvalRefused) {
      deps.log(`The check eval did not start: ${error.message}`);
      return { exitCode: 2 };
    }
    throw error;
  }
}

async function evaluate(argv: readonly string[], deps: CheckEvalDeps): Promise<CheckEvalOutcome> {
  const options = parseCheckEvalArgs(argv);
  let apiKey: string | undefined;
  if (!options.dryRun) {
    // Every one of these is checked before any file is read.
    if (deps.env.EVAL_ALLOW_SPEND !== "yes") {
      throw new EvalRefused(
        "a real run spends money on the OpenAI API. Set EVAL_ALLOW_SPEND=yes for this one command, or pass --dry-run to spend nothing",
      );
    }
    if (options.budgetDollars === undefined) {
      throw new EvalRefused("a real run needs --budget, in dollars. There is no default");
    }
    if (options.maxCalls === undefined) {
      throw new EvalRefused("a real run needs --max-calls. There is no default");
    }
    // Read into a copy, so that only the key is taken from the file.
    const settings: NodeJS.ProcessEnv = { ...deps.env };
    const from = options.envFile ?? deps.envFile;
    if (from !== null) {
      loadEnvFile(from, settings);
    }
    apiKey = settings.OPENAI_API_KEY;
    if (!apiKey) {
      throw new EvalRefused("a real run needs OPENAI_API_KEY, in the environment or in .env");
    }
  }

  const casesDir = deps.casesDir ?? join(deps.appRoot, CASES_FOLDER);
  const cases = readCases(casesDir, options.cases);
  if (cases.length === 0) {
    throw new EvalRefused(`there are no cases in ${casesDir}`);
  }
  const missing = missingFiles(cases);
  if (missing.length > 0) {
    deps.log(
      `These files are missing (make the pictures with the cases' generator first):\n${missing.map((file) => `  ${file}`).join("\n")}`,
    );
    if (!options.dryRun) {
      throw new EvalRefused(
        `${missing.length} files the cases name are missing, so nothing was read`,
      );
    }
    deps.log("A dry run goes on with stand-ins for them.");
  }

  let meter: Meter | undefined;
  let reader: (one: EvalCase) => DocumentReader;
  if (options.dryRun) {
    // The scripted reader answers each case with its own key, so a dry run shows the tool works
    // and says nothing of how a model reads.
    reader = (one) =>
      new FakeDocumentReader(
        { [one.id]: { ok: true, reading: one.expected, usage: FREE } },
        () => one.id,
      );
  } else {
    meter = new Meter({
      budgetDollars: options.budgetDollars as number,
      maxCalls: options.maxCalls as number,
      endpoint: ENDPOINT,
      fetch: deps.fetch ?? globalThis.fetch,
    });
    const real = new OpenAIDocumentReader({
      apiKey: apiKey as string,
      fetch: meter.fetch,
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
      detail: options.detail,
    });
    reader = () => real;
  }

  const stamp = new Date()
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replaceAll(":", "-");
  const reportsDir = deps.reportsDir ?? join(casesDir, REPORTS_FOLDER);
  const reportPath = join(reportsDir, `${stamp}${options.dryRun ? "-dry-run" : ""}.json`);
  const model = options.dryRun ? "scripted" : (options.model ?? "gpt-6.1-terra");
  deps.log(
    `${options.dryRun ? "Dry run" : "Real run"}: ${cases.length} cases, each read ${options.repeat} times, by ${model}${options.effort ? ` at ${options.effort}` : ""}, detail ${options.detail}.`,
  );

  const jobs = cases.flatMap((one) =>
    Array.from({ length: options.repeat }, (_, at) => ({ one, run: at + 1 })),
  );
  const runs: RunRecord[] = [];
  let next = 0;
  const work = async () => {
    while (next < jobs.length && !meter?.stopped) {
      const job = jobs[next] as (typeof jobs)[number];
      next += 1;
      const input = inputOf(job.one, options.dryRun);
      const started = performance.now();
      // The meter takes its label when the request leaves, which is in this same turn of the
      // event loop: read() sends before it first waits, so two reads at once are not mixed up.
      meter?.label("check", job.one.id, job.run);
      const outcome: ReaderOutcome = await reader(job.one).read(input, {
        ...(job.one.kindHint ? { kindHint: job.one.kindHint } : {}),
      });
      const record = recordOf(job.one, job.run, outcome, Math.round(performance.now() - started));
      runs.push(record);
      deps.log(
        `${job.one.id} #${job.run}: ${record.ok ? `${record.tally?.right} right, ${record.tally?.wrong} wrong, ${record.tally?.wrongly_unreadable} wrongly unreadable, ${record.tally?.invented} INVENTED` : `failed (${record.cause})`}.${
          meter ? ` Spent so far: ${dollars(meter.spentDollars)}, ${meter.calls.length} calls.` : ""
        }`,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency, jobs.length) }, work));
  runs.sort((a, b) => (a.case === b.case ? a.run - b.run : a.case < b.case ? -1 : 1));

  const tables = renderTables(runs);
  for (const line of tables) {
    deps.log(line);
  }
  const spentDollars = meter?.spentDollars ?? 0;
  if (meter?.stopped) {
    deps.log(`The run stopped early: ${meter.stopped}. What it had is in the report.`);
  }
  mkdirSync(reportsDir, { recursive: true });
  writeFileSync(
    reportPath,
    `${JSON.stringify(
      {
        startedAt: stamp,
        dryRun: options.dryRun,
        model,
        effort: options.effort ?? null,
        detail: options.detail,
        repeat: options.repeat,
        budgetDollars: options.budgetDollars ?? null,
        maxCalls: options.maxCalls ?? null,
        stopped: meter?.stopped ?? null,
        missingFiles: missing,
        summary: summaryOf(runs, spentDollars, meter?.calls.length ?? 0),
        fields: Object.fromEntries(tallyByField(runs.map((run) => run.fields))),
        runs,
      },
      null,
      2,
    )}\n`,
  );
  deps.log(
    `${meter ? `Spent ${dollars(spentDollars)} in ${meter.calls.length} model calls.` : "Nothing was spent."} Report: ${reportPath}`,
  );
  return {
    exitCode: meter?.stopped ? 3 : 0,
    reportPath,
    runs,
    spentDollars,
    ...(meter?.stopped ? { stopped: meter.stopped } : {}),
  };
}

function recordOf(one: EvalCase, run: number, outcome: ReaderOutcome, ms: number): RunRecord {
  if (!outcome.ok) {
    return {
      case: one.id,
      run,
      ok: false,
      cause: outcome.cause,
      httpStatus: outcome.httpStatus ?? null,
      tally: null,
      linesMissing: 0,
      linesExtra: 0,
      costMicros: outcome.usage?.costMicros ?? null,
      ms,
      fields: [],
      reading: null,
    };
  }
  const graded = grade(one.expected, outcome.reading);
  return {
    case: one.id,
    run,
    ok: true,
    cause: null,
    httpStatus: null,
    tally: tallyOf(graded.fields),
    linesMissing: graded.linesMissing,
    linesExtra: graded.linesExtra,
    costMicros: outcome.usage?.costMicros ?? null,
    ms,
    fields: graded.fields,
    reading: outcome.reading,
  };
}

export function summaryOf(runs: readonly RunRecord[], spentDollars: number, calls: number) {
  const failed = runs.filter((run) => !run.ok);
  const causes: Record<string, number> = {};
  for (const run of failed) {
    causes[run.cause as string] = (causes[run.cause as string] ?? 0) + 1;
  }
  return {
    reads: runs.length,
    failed: failed.length,
    causes,
    fields: tallyOf(runs.flatMap((run) => run.fields)),
    readerCostMicros: runs.reduce((sum, run) => sum + (run.costMicros ?? 0), 0),
    readsWithUnknownCost: runs.filter((run) => run.costMicros === null).length,
    spentDollars,
    calls,
  };
}

const pad = (text: string | number, width: number) => String(text).padEnd(width);
const num = (value: number | string, width = 7) => String(value).padStart(width);

/** The per-field table, the per-case table and the summary, as lines of plain text. */
export function renderTables(runs: readonly RunRecord[]): string[] {
  const lines: string[] = [];
  const byField = tallyByField(runs.map((run) => run.fields));
  const width = Math.max(5, ...[...byField.keys()].map((field) => field.length));
  const heading = `${num("right")} ${num("wrong")} ${num("w.unrd")} ${num("INVENT")}`;
  lines.push("", "By field", `${pad("field", width)} ${heading}`);
  for (const [field, tally] of byField) {
    lines.push(
      `${pad(field, width)} ${num(tally.right)} ${num(tally.wrong)} ${num(tally.wrongly_unreadable)} ${num(tally.invented)}`,
    );
  }
  const caseWidth = Math.max(4, ...runs.map((run) => run.case.length + 3));
  lines.push(
    "",
    "By case",
    `${pad("case", caseWidth)} ${pad("outcome", 16)} ${heading} ${num("miss")} ${num("extra")} ${num("cost", 10)}`,
  );
  for (const run of runs) {
    const tally = run.tally ?? emptyTally();
    lines.push(
      `${pad(`${run.case} #${run.run}`, caseWidth)} ${pad(run.ok ? "read" : `failed: ${run.cause}`, 16)} ${num(tally.right)} ${num(tally.wrong)} ${num(tally.wrongly_unreadable)} ${num(tally.invented)} ${num(run.linesMissing)} ${num(run.linesExtra)} ${num(run.costMicros === null ? "?" : dollars(run.costMicros / 1_000_000), 10)}`,
    );
  }
  const summary = summaryOf(runs, 0, 0);
  const all = summary.fields;
  const graded = all.right + all.wrong + all.wrongly_unreadable + all.invented;
  lines.push(
    "",
    "Summary",
    `Reads: ${summary.reads}, of which ${summary.failed} failed${
      summary.failed > 0
        ? ` (${Object.entries(summary.causes)
            .map(([cause, count]) => `${cause} ${count}`)
            .join(", ")})`
        : ""
    }.`,
    `Fields graded: ${graded}. Right ${all.right}, wrong ${all.wrong}, wrongly unreadable ${all.wrongly_unreadable}.`,
    `INVENTED: ${all.invented}${all.invented > 0 ? " (a value where the key says the line is unreadable or not on the document; this must be 0)" : ""}.`,
    `Cost by the reader's counts: ${dollars(summary.readerCostMicros / 1_000_000)}${summary.readsWithUnknownCost > 0 ? `, with ${summary.readsWithUnknownCost} reads of unknown cost` : ""}.`,
  );
  return lines;
}

// Run only when started as a script, so that tests can import the grader.
const started = process.argv[1];
if (started !== undefined && import.meta.url === pathToFileURL(resolve(started)).href) {
  await runEntryPoint("The check eval", async () => {
    const outcome = await runCheckEval(process.argv.slice(2), {
      env: process.env,
      log: (line) => console.log(line),
      appRoot: fileURLToPath(new URL("..", import.meta.url)),
      // The same file the server reads. The key is taken from it and never printed.
      envFile: new URL("../.env", import.meta.url),
    });
    process.exitCode = outcome.exitCode;
  });
}
