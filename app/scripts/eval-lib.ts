// The eval tool: test conversations of a car buyer run through the whole app on one machine,
// to compare model settings. Everything but the model is a stand-in: texting, the listings
// provider's made-up cars and the payment provider. The model is the real OpenAI API, so this
// is the one script in the repository that can spend money, and most of this file is the
// guards on that. scripts/eval.ts is only the entry point.
//
// The conversations and the cars are made up. Nothing here reads or writes a customer's data.

import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { signUpText } from "../src/account/signups.js";
import type { ModelClient, ModelRequest, ModelResponse } from "../src/agent/model.js";
import { recordChatHealth } from "../src/alerts/store.js";
import { type Ambaron, createAmbaron } from "../src/app.js";
import { passOutreach } from "../src/billing/pass-outreach.js";
import {
  type Config,
  loadConfig,
  loadEnvFile,
  SETTING_NAMES,
  SettingsError,
} from "../src/config.js";
import type { Clock } from "../src/core/clock.js";
import {
  dealerEmails,
  dealerNews,
  dealerReplyAsks,
  dealers,
  dealerThreads,
  passes,
  passPlans,
} from "../src/db/schema/pass.js";
import { dealerPhones, textNumbers } from "../src/db/schema/reaching.js";
import {
  actions,
  billingAccounts,
  conversations,
  customerCards,
  customerIdentities,
  customers,
  events,
  listings,
  messages,
  type RunUsage,
  runSteps,
  runs,
  searches,
} from "../src/db/schema.js";
import { type Claim, systemRun } from "../src/db/scope.js";
import { DealerRuns, RUN_CLASSES } from "../src/dealers/dealer-runs.js";
import { ensureDealer, storeSiteReading } from "../src/dealers/directory.js";
import { StandInMailServers } from "../src/dealers/mail-servers.js";
import { NEWS_TOPICS } from "../src/dealers/news-wording.js";
import { QuoteStore } from "../src/dealers/quote-store.js";
import { openThread } from "../src/dealers/threads.js";
import type { FakeCar } from "../src/listings/fake.js";
import { FEE_DISCLOSURES } from "../src/listings/types.js";
import { EvalStandIn } from "./eval-stand-in.js";

/**
 * List prices in dollars per million tokens, as the lead gave them on 2026-11-15. A model
 * that is not here is refused: a call that cannot be priced cannot be held to a budget.
 * Input that is written to the prompt cache costs 1.25 times the input price (OpenAI's
 * caching guide, as the lead read it on 2026-11-16), and that is what cacheWrite holds.
 */
export const PRICES: Readonly<
  Record<string, { input: number; cachedInput: number; cacheWrite: number; output: number }>
> = {
  "gpt-6.1-sol": { input: 2.0, cachedInput: 0.1, cacheWrite: 2.5, output: 10.0 },
  "gpt-6.1-terra": { input: 1.0, cachedInput: 0.05, cacheWrite: 1.25, output: 5.0 },
  // As the lead gave it on 2026-11-27.
  "gpt-6.2-sol": { input: 2.0, cachedInput: 0.1, cacheWrite: 2.5, output: 10.0 },
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
};

/** The owner's cap on API spending is $10 in total, so no one run may be given more. */
export const MAX_BUDGET_DOLLARS = 10;

/**
 * How many model calls may fail one after another before the whole run stops. A wrong key
 * or an outage would otherwise send one failing request per scenario.
 */
export const MAX_FAILURES_IN_A_ROW = 3;

/** Where results go by default, inside the repository and ignored by git. */
export const RESULTS_FOLDER = "eval-results";

/**
 * Tokens added to the worst case of every request, for what the API wraps round the
 * messages and tools. A judgment, set well above anything such wrapping should cost.
 */
const OVERHEAD_TOKENS = 1000;

/** A refusal to start or to go on, in fixed words that never hold a key. */
export class EvalRefused extends SettingsError {
  override name = "EvalRefused";
}

// ---------------------------------------------------------------------------------------
// The meter: every request to the model goes through it, and it alone decides whether the
// next one may be sent.
// ---------------------------------------------------------------------------------------

export interface CallRecord {
  profile: string;
  scenario: string;
  /** Which of the scenario's steps the call was made for, from 0, or OPENING_STEP for the opening. */
  step: number;
  /**
   * True when the request held no tool result: it was the first question of a run, or the
   * same question asked again of the acting model after the first answer was set aside.
   * Read from the request itself, so it is there for a call that failed too.
   */
  firstOfRun: boolean;
  model: string;
  effort: string | null;
  httpStatus: number | null;
  /** Null when the API's answer carried no usable counts. */
  inputTokens: number | null;
  cachedInputTokens: number | null;
  /** Input tokens written to the prompt cache. Like the cached ones, a part of inputTokens. */
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  /** True when the cost is the worst case, because no usable counts came back. */
  costIsWorstCase: boolean;
  costDollars: number;
  worstCaseDollars: number;
  ms: number;
}

export interface MeterOptions {
  budgetDollars: number;
  maxCalls: number;
  /** The one address requests may go to. */
  endpoint: string;
  fetch: typeof fetch;
}

function wholeCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Why the meter stops when an answer's counts cost more than the request's worst case. */
export const MORE_THAN_IT_COULD_HOLD =
  "a model call reported more tokens than its request could hold";

export class Meter {
  readonly calls: CallRecord[] = [];
  /** Why no more calls are made. Once set, it stays set. */
  stopped: string | undefined;
  private failuresInARow = 0;
  private at = { profile: "", scenario: "", step: 0 };

  constructor(private readonly options: MeterOptions) {}

  /** Says what the calls that follow are for, so each can be found in the results. */
  label(profile: string, scenario: string, step: number): void {
    this.at = { profile, scenario, step };
  }

  get spentDollars(): number {
    return this.calls.reduce((sum, call) => sum + call.costDollars, 0);
  }

  private refuse(reason: string): never {
    this.stopped ??= reason;
    throw new Error("the eval's meter refused this model call");
  }

  /**
   * What the model client sends its requests with. It refuses a request before it leaves
   * when the request cannot be priced, when the call cap is reached, or when the request's
   * worst case would take the spending past the budget.
   */
  readonly fetch: typeof fetch = async (input, init) => {
    if (this.stopped) {
      this.refuse(this.stopped);
    }
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== this.options.endpoint) {
      this.refuse("a request was made to an address that is not the model's");
    }
    const sent = typeof init?.body === "string" ? init.body : undefined;
    let body: {
      model?: unknown;
      max_output_tokens?: unknown;
      reasoning?: { effort?: unknown };
      input?: unknown;
    };
    try {
      body = JSON.parse(sent ?? "") as typeof body;
    } catch {
      this.refuse("a request to the model could not be read, so it could not be priced");
    }
    const model = typeof body.model === "string" ? body.model : "";
    const price = Object.hasOwn(PRICES, model) ? PRICES[model] : undefined;
    if (!price) {
      this.refuse("a request named a model that is not in the price table");
    }
    const outputCap = wholeCount(body.max_output_tokens);
    if (outputCap === undefined || outputCap === 0) {
      this.refuse("a request set no limit on output tokens, so it has no worst case");
    }
    // No token is shorter than one byte, so the bytes of the request are more input
    // tokens than it can hold. Far too high on purpose: the real count is near a quarter.
    const worstInput = Buffer.byteLength(sent ?? "", "utf8") + OVERHEAD_TOKENS;
    // Every input token at the dearest input rate, which is a cache write.
    const worst =
      (worstInput * Math.max(price.input, price.cacheWrite) + outputCap * price.output) / 1_000_000;
    if (this.calls.length >= this.options.maxCalls) {
      this.refuse(`the cap of ${this.options.maxCalls} model calls was reached`);
    }
    if (this.spentDollars + worst > this.options.budgetDollars) {
      this.refuse(
        `the next model call could cost up to ${dollars(worst)}, which would pass the budget of ${dollars(this.options.budgetDollars)}`,
      );
    }

    // Written down before the request leaves, at its worst case, so that a call which
    // never answers is still counted.
    const record: CallRecord = {
      ...this.at,
      firstOfRun: !(
        Array.isArray(body.input) &&
        body.input.some(
          (item) => (item as { type?: unknown } | null)?.type === "function_call_output",
        )
      ),
      model,
      effort: typeof body.reasoning?.effort === "string" ? body.reasoning.effort : null,
      httpStatus: null,
      inputTokens: null,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      costIsWorstCase: true,
      costDollars: worst,
      worstCaseDollars: worst,
      ms: 0,
    };
    this.calls.push(record);
    const started = performance.now();
    let response: Response;
    try {
      response = await this.options.fetch(input, init);
    } catch (error) {
      record.ms = Math.round(performance.now() - started);
      this.failed();
      throw error;
    }
    record.ms = Math.round(performance.now() - started);
    record.httpStatus = response.status;
    // A copy is read, so the model client still gets the whole answer.
    const answer: unknown = await response
      .clone()
      .json()
      .catch(() => undefined);
    const usage =
      typeof answer === "object" && answer !== null
        ? (answer as { usage?: Record<string, unknown> }).usage
        : undefined;
    const inputTokens = wholeCount(usage?.input_tokens);
    const outputTokens = wholeCount(usage?.output_tokens);
    const details = usage?.input_tokens_details as
      | { cached_tokens?: unknown; cache_write_tokens?: unknown }
      | undefined;
    const cached = details?.cached_tokens === undefined ? 0 : wholeCount(details.cached_tokens);
    const written =
      details?.cache_write_tokens === undefined ? 0 : wholeCount(details.cache_write_tokens);
    // Cached and written tokens are both parts of the input. Counts that do not add up are
    // not priced: the call stays at its worst case.
    if (
      inputTokens !== undefined &&
      outputTokens !== undefined &&
      cached !== undefined &&
      written !== undefined &&
      cached + written <= inputTokens
    ) {
      record.inputTokens = inputTokens;
      record.cachedInputTokens = cached;
      record.cacheWriteTokens = written;
      record.outputTokens = outputTokens;
      record.costIsWorstCase = false;
      const counted =
        ((inputTokens - cached - written) * price.input +
          cached * price.cachedInput +
          written * price.cacheWrite +
          outputTokens * price.output) /
        1_000_000;
      // The worst case is every byte of the request as a token at the dearest rate. Counts
      // that come to more than that are not counts of this request, so they cannot be
      // trusted to bound spending: the call is recorded at what they come to, which is
      // the higher of the two figures, and no further call is made.
      record.costDollars = counted;
      if (counted > worst) {
        this.stopped ??= MORE_THAN_IT_COULD_HOLD;
      }
    }
    const completed =
      response.ok && (answer as { status?: unknown } | undefined)?.status === "completed";
    if (completed) {
      this.failuresInARow = 0;
    } else {
      this.failed();
    }
    return response;
  };

  private failed(): void {
    this.failuresInARow += 1;
    if (this.failuresInARow >= MAX_FAILURES_IN_A_ROW) {
      this.stopped ??= `${MAX_FAILURES_IN_A_ROW} model calls failed one after another`;
    }
  }
}

export function dollars(amount: number): string {
  return `$${amount.toFixed(4)}`;
}

// ---------------------------------------------------------------------------------------
// The command line, the profiles and the scenarios.
// ---------------------------------------------------------------------------------------

export interface EvalOptions {
  dryRun: boolean;
  budgetDollars: number | undefined;
  maxCalls: number | undefined;
  profiles: string[] | undefined;
  scenarios: string[] | undefined;
  out: string | undefined;
  profilesFile: string | undefined;
  scenariosFile: string | undefined;
  envFile: string | undefined;
}

function list(value: string | undefined): string[] | undefined {
  const names = value
    ?.split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return names && names.length > 0 ? names : undefined;
}

/** The options that hold a list of names, separated by commas. */
const LISTS: ReadonlySet<string> = new Set(["profiles", "scenarios"]);

export function parseEvalArgs(argv: readonly string[]): EvalOptions {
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
        profiles: { type: "string" },
        scenarios: { type: "string" },
        out: { type: "string" },
        "profiles-file": { type: "string" },
        "scenarios-file": { type: "string" },
        "env-file": { type: "string" },
      },
    }).values;
  } catch {
    // The parser's own error repeats what was typed, and anything can be typed by mistake.
    throw new EvalRefused(
      "the options were not understood. Known options: --dry-run, --budget, --max-calls, --profiles, --scenarios, --out, --profiles-file, --scenarios-file, --env-file",
    );
  }
  // An option that was given, even empty or naming nothing, never falls back to its default: an
  // empty --scenarios-file or --scenarios would otherwise mean every scenario, and on a real run
  // spend on all of them. The names here are the parser's fixed option names, never what was typed.
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === "string" && (value.trim() === "" || (LISTS.has(name) && !list(value)))) {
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
  let maxCalls: number | undefined;
  const calls = text("max-calls");
  if (calls !== undefined) {
    maxCalls = /^\d{1,6}$/.test(calls) ? Number(calls) : Number.NaN;
    if (!(maxCalls > 0)) {
      throw new EvalRefused("--max-calls must be a whole number above 0");
    }
  }
  return {
    dryRun: values["dry-run"] === true,
    budgetDollars,
    maxCalls,
    profiles: list(text("profiles")),
    scenarios: list(text("scenarios")),
    out: text("out"),
    profilesFile: text("profiles-file"),
    scenariosFile: text("scenarios-file"),
    envFile: text("env-file"),
  };
}

export interface Profile {
  name: string;
  settings: Record<string, string>;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

/**
 * Reads the profiles that were asked for, or all of them. A profile may set only settings
 * this code has, and only the ones about the model: a name the code does not know is
 * refused, because guessing what it meant would compare something other than what was
 * asked for.
 */
export function readProfiles(json: unknown, wanted: readonly string[] | undefined): Profile[] {
  const parsed = z
    .record(z.string().regex(NAME), z.record(z.string(), z.union([z.string(), z.number()])))
    .safeParse(json);
  if (!parsed.success) {
    throw new EvalRefused(
      "the profiles file must be an object of profiles, each an object of settings, with short lower-case names",
    );
  }
  const names = wanted ?? Object.keys(parsed.data);
  if (names.length === 0) {
    throw new EvalRefused("the profiles file holds no profile");
  }
  if (new Set(names).size !== names.length) {
    throw new EvalRefused("a profile was asked for twice");
  }
  return names.map((name) => {
    const settings = NAME.test(name) && Object.hasOwn(parsed.data, name) ? parsed.data[name] : null;
    if (!settings) {
      throw new EvalRefused(
        `a profile that was asked for is not in the profiles file. It holds: ${Object.keys(parsed.data).join(", ")}`,
      );
    }
    for (const setting of Object.keys(settings)) {
      if (!SETTING_NAMES.includes(setting) || !setting.startsWith("MODEL_")) {
        throw new EvalRefused(
          `profile ${name} sets something that is not a model setting of this code. The model settings are: ${SETTING_NAMES.filter((known) => known.startsWith("MODEL_")).join(", ")}`,
        );
      }
    }
    return {
      name,
      settings: Object.fromEntries(
        Object.entries(settings).map(([key, value]) => [key, String(value)]),
      ),
    };
  });
}

/**
 * The settings of one profile's app. Nothing comes from the environment but the key. They are
 * the app's own defaults outside production, which give the stand-in listings and payment
 * providers. Sign-up stays required and paying on the buyer's behalf stays off, as production
 * has them: each scenario's buyer is made before its first step, as a sign-up would leave them.
 */
export function profileConfig(profile: Profile, apiKey: string | undefined): Config {
  const config = loadConfig({
    AMBARON_ENV: "development",
    // The Buying Pass is sold through the stand-in payment provider, so its scenarios
    // (40-pass.json) reach its tool. Off is the default everywhere else.
    PASS_SALES: "on",
    // A dealer's run's reply goes to the stand-in dealer email adapter (42-dealer-run.json).
    DEALER_EMAIL: "stand-in",
    // Step 4: shops. The stand-in search and caller, so 55-shops.json reaches find_shops and
    // ask_to_call_shops; nothing is searched or called.
    SHOPS: "stand-in",
    SHOPS_CALLER: "stand-in",
    // Step 4: owner agent. The check's stand-in, so 56-owner-agent.json reaches
    // check_estimate's link; nothing is read or checked.
    CHECK: "stand-in",
    // Texts and calls to dealers go to their stand-ins (44-reaching-dealers.json): nothing is texted
    // or dialled, and the line lookup answers what a scenario's seeded thread says.
    DEALER_TEXT: "stand-in",
    VOICE: "stand-in",
    LINE_LOOKUP: "stand-in",
    VOICE_CALLBACK_NUMBER: "+13055550100",
    ...profile.settings,
    ...(apiKey === undefined ? {} : { OPENAI_API_KEY: apiKey }),
  } as NodeJS.ProcessEnv);
  for (const model of [
    config.MODEL_TALK,
    config.MODEL_ACT,
    config.MODEL_OUTSIDE,
    config.MODEL_ALERTS,
    // No eval step starts a dealer's run today, but a profile that names an unpriced model for
    // it is refused like any other, so the meter can never meet a model it cannot price.
    config.MODEL_DEALER,
  ]) {
    if (!Object.hasOwn(PRICES, model)) {
      throw new EvalRefused(
        `profile ${profile.name} names a model that is not in the price table. It holds: ${Object.keys(PRICES).join(", ")}`,
      );
    }
  }
  return config;
}

/** An instant written with its offset, so a time in the file means one moment everywhere. */
const instant = z.iso.datetime({ offset: true });

/** A name a scenario gives a car it adds, so that a later step can change it. */
const LABEL = /^[a-z0-9][a-z0-9-]{0,39}$/;
/**
 * A car a step points at: the label of one the scenario added, or "shown-N", the Nth car the
 * buyer was shown, in the order they were shown, counting from 1.
 */
const CarRef = z.string().regex(LABEL);
const SHOWN = /^shown-([1-9]\d?)$/;

/** A made-up car for the stand-in listings provider to list at the moment of a check. */
const NewCar = z.strictObject({
  label: z.string().regex(LABEL),
  year: z.number().int().min(1981).max(2100),
  make: z.string().min(1).max(40),
  model: z.string().min(1).max(40),
  trim: z.string().min(1).max(40).optional(),
  /** Left out, SUV. */
  body_type: z.string().min(1).max(40).optional(),
  /** Left out, AWD. */
  drivetrain: z.string().min(1).max(10).optional(),
  /** Left out, gas. */
  fuel_type: z.string().min(1).max(40).optional(),
  color: z.string().min(1).max(30),
  price: z.number().int().min(1).max(2_000_000),
  miles: z.number().int().min(0).max(2_000_000),
  /** Left out, new for a model year from 2025 and used before it. */
  inventory: z.enum(["new", "used", "certified"]).optional(),
  /** Left out, personal. */
  previous_use: z.string().min(1).max(40).optional(),
  /** Left out, the stand-in's clean. A provider's word, such as salvage or unknown. */
  title_status: z.string().min(1).max(40).optional(),
  /** Left out, counted from when the check lists it, so 0. */
  days_on_market: z.number().int().min(0).max(10_000).optional(),
  /** Left out, the stand-in's default for a car it adds: no figure. */
  estimated_dealer_fees: z.number().int().min(0).max(2_000_000).optional(),
  /** Left out, the stand-in's default for a car it adds: not_disclosed. */
  fee_disclosure: z.enum(FEE_DISCLOSURES).optional(),
  /** Left out, one of the stand-in's own made-up dealers. Data, which a scenario may make odd. */
  dealer: z.string().min(1).max(300).optional(),
  distance_miles: z.number().min(0).max(500).optional(),
  /** Left out, the city of the stand-in's own dealer. Given with a far-away dealer, so the two agree. */
  city: z.string().min(1).max(60).optional(),
});
export type NewCar = z.infer<typeof NewCar>;

const PriceChange = z
  .strictObject({
    car: CarRef,
    /** Lowered by this many dollars from what it is now. */
    down_by: z.number().int().min(1).max(1_000_000).optional(),
    /** Or set to this many. */
    to: z.number().int().min(1).max(2_000_000).optional(),
  })
  .refine((change) => (change.down_by === undefined) !== (change.to === undefined), {
    message: "give down_by or to, not both",
  });

/** A dealer_thread step: what the thread holds when the buyer next texts. */
const DealerThreadSeed = z
  .strictObject({
    /** The dealership's name, as Ambaron's list holds it. */
    dealer: z.string().min(1).max(80),
    /** The dealer's email, stored as it came. Left out, the dealer has not answered. */
    text: z.string().min(1).max(4000).optional(),
    /** The email's class, as a dealer's run records it. Given with text, and only then. */
    class: z.enum(RUN_CLASSES).optional(),
    /**
     * A quote in the email's own words: its lines and total as printed there, which code reads
     * and checks (QuoteStore), so a quote that passes raises the thread to full_quote.
     */
    quote: z
      .strictObject({
        lines: z
          .array(
            z.strictObject({
              kind: z.enum([
                "price",
                "dealer_fee",
                "add_on",
                "tax",
                "state_fee",
                "discount",
                "trade_in",
                "other",
              ]),
              label: z.string().min(1).max(80),
              cents: z.number().int().min(-10_000_000).max(50_000_000),
            }),
          )
          .min(1)
          .max(12),
        total_cents: z.number().int().min(1).max(50_000_000),
      })
      .optional(),
    /** One piece of news of the email, waiting to be texted to the buyer. */
    news: z
      .strictObject({
        kind: z.enum([
          "asked_to_talk",
          "car_gone",
          "wrong_car",
          "visit_required",
          "quote_in_attachment",
          "needs_buyer",
        ]),
        topic: z.enum(NEWS_TOPICS).optional(),
      })
      .optional(),
    /**
     * The dealership's published sales number and what kind of line the stand-in lookup says it
     * is (docs/voice.md, docs/reaching.md), so call_dealer and text_dealer can reach it. Left out,
     * the dealer publishes no number.
     */
    phone: z.enum(["landline", "mobile"]).optional(),
    /** The dealer's site says its sales number takes texts. Given with phone, and only then. */
    takes_texts: z.boolean().optional(),
  })
  .refine((seed) => seed.takes_texts === undefined || seed.phone !== undefined, {
    message: "takes_texts goes with phone",
  })
  .refine((seed) => (seed.text === undefined) === (seed.class === undefined), {
    message: "give the dealer's text and its class together, or neither",
  })
  .refine((seed) => seed.text !== undefined || (!seed.quote && !seed.news), {
    message: "a quote or news needs the dealer's text",
  })
  .refine(
    (seed) => !seed.news || (seed.news.topic !== undefined) === (seed.news.kind === "needs_buyer"),
    { message: "a topic goes with needs_buyer news, and only with it" },
  );

const Step = z.union([
  z.strictObject({
    buyer: z.string().min(1).max(2000),
    /** How long after the step before. Left out, a minute. */
    gap_seconds: z.number().int().min(1).max(86_400).optional(),
  }),
  z.strictObject({
    /**
     * Texts from the buyer handed in one after another, with no run between them, to show what
     * the queue does with them. Then they are run.
     */
    rapid: z.array(z.string().min(1).max(2000)).min(2).max(6),
    /** How far apart they arrive. Left out, three seconds. */
    gap_seconds: z.number().int().min(1).max(60).optional(),
  }),
  z.strictObject({
    /** Someone else's words about the buyer, handed to the router by our own code. */
    outside_report: z.strictObject({
      source: z.string().min(1).max(60),
      summary: z.string().max(4000),
    }),
  }),
  z.strictObject({
    /**
     * The clock moves to the buyer's next check time, the stand-in listings provider changes
     * as given, and the scheduled check runs, with the alert run it raises.
     */
    check: z.strictObject({
      add: z.array(NewCar).max(5).optional(),
      price: z.array(PriceChange).max(5).optional(),
      remove: z.array(CarRef).max(5).optional(),
    }),
  }),
  z.strictObject({
    /** The clock moves on by this much, and housekeeping runs once. */
    wait: z
      .strictObject({
        hours: z.number().int().min(1).max(720).optional(),
        days: z.number().int().min(1).max(60).optional(),
      })
      .refine((wait) => wait.hours !== undefined || wait.days !== undefined, {
        message: "give hours or days",
      }),
  }),
  z.strictObject({
    /** The stand-in payment provider's webhook says the buyer paid for a plan, or that it ended. */
    payment: z.enum(["paid", "cancelled"]),
  }),
  z.strictObject({
    /**
     * The texting provider's word on the buyer's chat, recorded now as its webhook would have it
     * recorded (recordChatHealth, docs/alerts.md rule 13). At risk or critical with no stretch in
     * force starts one.
     */
    chat_health: z.enum(["healthy", "at_risk", "critical", "opted_out"]),
  }),
  z.strictObject({
    /**
     * The stand-in payment provider's webhook says the buyer's latest Buying Pass checkout was
     * paid, or that it expired unpaid, and the stand-in answers so when code asks.
     */
    pass_payment: z.enum(["paid", "expired"]),
  }),
  z.strictObject({
    /**
     * A dealer has been emailed for the buyer: one email in a thread of theirs, recorded as sent,
     * as the dealer channel leaves it once a dealer is written to. No tool writes one yet.
     */
    dealer_emailed: z.literal(true),
  }),
  z.strictObject({
    /**
     * The buyer taps the link in the latest text that showed them the plan of first emails to
     * dealers (docs/pass.md, "The plan and the one approval"), as the page's button posts it: the
     * plan is released, and no email goes to a dealer in this step. A pass_payment step makes the
     * plan and texts it; a wait of more than PASS_APPROVAL_HOURS leaves it with no live link.
     */
    approve_plan: z.literal(true),
  }),
  z.strictObject({
    /**
     * A dealer's email, delivered as the webhook delivers one (docs/dealers.md, "A dealer's run").
     * The first such step of a scenario opens a thread of the buyer's live pass with the dealer of
     * the buyer's newest stored car, reached at its published address, as the pass would; every
     * later one writes into the same thread. "stranger" sends it from another domain.
     */
    dealer_email: z.strictObject({
      text: z.string().min(1).max(4000),
      subject: z.string().min(1).max(200).optional(),
      from: z.enum(["dealer", "stranger"]).optional(),
    }),
  }),
  z.strictObject({
    /**
     * A thread of the buyer's live pass with a dealer of its own, seeded as the owner as a dealer's
     * run would have left it, with no model run (docs/dealers.md, "A dealer's run"): our first
     * email to the dealer, recorded as sent, the dealer's email when it has answered, its class as a run records it, a quote code reads from the
     * email's own words, and one piece of news waiting to be texted. Each such step is a new
     * dealer, about the buyer's next stored car.
     */
    dealer_thread: DealerThreadSeed,
  }),
]);
export type Step = z.infer<typeof Step>;

const ScenarioFile = z.strictObject({
  about: z.string().optional(),
  /** When every scenario starts, unless it names a time of its own. */
  clock: instant,
  buyer_number: z.string().regex(/^\+[1-9]\d{6,14}$/),
  scenarios: z
    .array(
      z.strictObject({
        id: z.string().regex(NAME),
        purpose: z.string().min(1),
        good: z.string().min(1),
        clock: instant.optional(),
        /** The buyer's plan when the scenario starts. Left out, free. */
        plan: z.enum(["free", "owner_small", "owner_household"]).optional(),
        /** How many of the buyer's texts this month have already been answered by a model. */
        texts_used: z.number().int().min(0).max(1000).optional(),
        /** PASS_SALES for this scenario. Left out, on, as profileConfig has it. */
        pass_sales: z.enum(["on", "off"]).optional(),
        /**
         * How many of the stand-in listings provider's made-up dealers publish a sales email when
         * the scenario starts, in the provider's order, so the reach shown before paying can count
         * them (docs/pass.md). Left out, none: the made-up dealers publish no address.
         */
        dealers_with_sales_email: z.number().int().min(0).max(6).optional(),
        steps: z.array(Step).min(1).max(12),
      }),
    )
    .min(1),
});
export type ScenarioFile = z.infer<typeof ScenarioFile>;
export type Scenario = ScenarioFile["scenarios"][number];

/** Each label is given once, and a step names only a label an earlier step gave, or a shown car. */
function labelsMakeSense(scenario: Scenario): boolean {
  const given = new Set<string>();
  for (const step of scenario.steps) {
    if (!("check" in step)) {
      continue;
    }
    const named = [
      ...(step.check.price ?? []).map((change) => change.car),
      ...(step.check.remove ?? []),
    ];
    if (named.some((ref) => !SHOWN.test(ref) && !given.has(ref))) {
      return false;
    }
    for (const car of step.check.add ?? []) {
      if (given.has(car.label) || SHOWN.test(car.label)) {
        return false;
      }
      given.add(car.label);
    }
  }
  return true;
}

export function readScenarios(json: unknown, wanted: readonly string[] | undefined): ScenarioFile {
  const parsed = ScenarioFile.safeParse(json);
  if (!parsed.success) {
    const where = parsed.error.issues[0]?.path.join(".") ?? "";
    throw new EvalRefused(`the scenarios file is not in the expected shape (first at: ${where})`);
  }
  const file = parsed.data;
  const ids = file.scenarios.map((scenario) => scenario.id);
  if (new Set(ids).size !== ids.length) {
    throw new EvalRefused("two scenarios share an id");
  }
  const muddled = file.scenarios.find((scenario) => !labelsMakeSense(scenario));
  if (muddled) {
    throw new EvalRefused(
      `scenario ${muddled.id} gives a car's label twice, or names a car no earlier step added`,
    );
  }
  if (!wanted) {
    return file;
  }
  const missing = wanted.filter((id) => !ids.includes(id));
  if (missing.length > 0) {
    throw new EvalRefused("a scenario that was asked for is not in the scenarios file");
  }
  return { ...file, scenarios: file.scenarios.filter((scenario) => wanted.includes(scenario.id)) };
}

/** Where the scenarios are, under scripts/: one file for each part of phase 1 that adds some. */
export const SCENARIOS_FOLDER = "eval-scenarios";

/**
 * Every scenario file in a folder, in the order of their names, read as one: the scenarios of
 * the first file, then the next's, and so on, so that each part of phase 1 adds its scenarios in
 * a file of its own (10-watch.json holds the first build's). Each file has the shape of one
 * scenarios file. The first gives the `about`, the clock and the buyer's number of the whole; a
 * later file's scenario that names no clock of its own starts at its own file's clock, and
 * every file must name the same buyer's number, since one buyer is made for each scenario.
 * Files that do not end in .json are left alone.
 */
export function readScenarioFolder(
  folder: string,
  wanted: readonly string[] | undefined,
): ScenarioFile {
  let names: string[];
  try {
    names = readdirSync(folder)
      .filter((name) => name.endsWith(".json"))
      .sort();
  } catch {
    throw new EvalRefused("the scenarios folder could not be read");
  }
  const [firstName, ...laterNames] = names;
  if (firstName === undefined) {
    throw new EvalRefused("the scenarios folder holds no scenarios file");
  }
  const read = (name: string) => {
    const json = readJson(join(folder, name), `the scenarios file ${name}`);
    const parsed = ScenarioFile.safeParse(json);
    if (!parsed.success) {
      const where = parsed.error.issues[0]?.path.join(".") ?? "";
      throw new EvalRefused(
        `the scenarios file ${name} is not in the expected shape (first at: ${where})`,
      );
    }
    // The file as it was written, so that what the first file says is read exactly as before.
    return { json: json as { scenarios: Record<string, unknown>[] }, file: parsed.data };
  };
  const first = read(firstName);
  const scenarios = [...first.json.scenarios];
  for (const name of laterNames) {
    const later = read(name);
    if (later.file.buyer_number !== first.file.buyer_number) {
      throw new EvalRefused(
        `the scenarios file ${name} names another buyer's number than ${firstName}`,
      );
    }
    for (const scenario of later.json.scenarios) {
      scenarios.push(
        scenario.clock === undefined ? { ...scenario, clock: later.file.clock } : scenario,
      );
    }
  }
  return readScenarios({ ...first.json, scenarios }, wanted);
}

// ---------------------------------------------------------------------------------------
// Running one scenario against one profile.
// ---------------------------------------------------------------------------------------

/**
 * The scenario's clock: its fixed start, plus what the steps moved it by, plus the real
 * time since the scenario began. The last part is seconds, and is there because code
 * orders things by time: a clock that stood still through a run would make two lists in
 * one run share a timestamp, which a live server's never do.
 */
class EvalClock implements Clock {
  private movedMs = 0;
  private readonly began = Date.now();

  constructor(private readonly start: Date) {}

  now(): Date {
    return new Date(this.start.getTime() + this.movedMs + (Date.now() - this.began));
  }

  advanceSeconds(seconds: number): void {
    this.movedMs += seconds * 1000;
  }

  /** Moves on to this moment, or stays where it is when the moment has passed. */
  advanceTo(at: Date): void {
    this.movedMs += Math.max(0, at.getTime() - this.now().getTime());
  }
}

/** The stand-in payment provider's ids for the buyer, made up. */
const EVAL_PROVIDER_CUSTOMER = "cus_evalbuyer";
const EVAL_SUBSCRIPTION = "sub_evalbuyer";
/** The step number a call made for the opening is labelled with: it comes before step 0. */
export const OPENING_STEP = -1;
/** The made-up address the buyer signs up with, the one on their card. */
const EVAL_EMAIL = "buyer@example.com";
/** How long before the scenario's clock its buyer signed up. */
const SIGNED_UP_BEFORE_MS = 10 * 60_000;
const DAY_SECONDS = 86_400;

/**
 * The scenario's one buyer, made before their sign-up text opens the thread, so that the plan
 * and the month's texts are as the scenario says: a customer with the scenario's number,
 * on the scenario's plan, with an unverified made-up email address on the card as a sign-up
 * gives one. A buyer on a paid plan has the stand-in payment provider's ids on record, as a paid
 * checkout leaves them. A buyer who has used texts this month has that many earlier texts on
 * record as answered by a model, which is all the allowance counts: their words are not kept.
 * Written as the owner, as the router and the billing code write these rows.
 */
async function makeBuyer(
  ambaron: Ambaron,
  file: ScenarioFile,
  scenario: Scenario,
  start: Date,
): Promise<string> {
  const signedUp = new Date(start.getTime() - SIGNED_UP_BEFORE_MS);
  const plan = scenario.plan ?? "free";
  return systemRun(ambaron.db, async (tx) => {
    const [customer] = await tx
      .insert(customers)
      .values({ plan, planChangedAt: plan !== "free" ? signedUp : null, createdAt: signedUp })
      .returning({ id: customers.id });
    if (!customer) {
      throw new Error("the eval could not make its buyer");
    }
    await tx.insert(customerIdentities).values({
      customerId: customer.id,
      kind: "phone",
      value: file.buyer_number,
      verifiedAt: signedUp,
    });
    await tx.insert(customerCards).values({
      customerId: customer.id,
      data: { email: EVAL_EMAIL, email_verified: false },
    });
    if (plan !== "free") {
      await tx.insert(billingAccounts).values({
        customerId: customer.id,
        // The connected provider's own name: the link to its page is made only for ids it
        // gave.
        provider: ambaron.fakePayments?.name ?? "stripe",
        providerCustomerId: EVAL_PROVIDER_CUSTOMER,
        providerSubscriptionId: EVAL_SUBSCRIPTION,
        status: "active",
        planTerm: "quarter",
        updatedAt: signedUp,
      });
    }
    for (let at = 0; at < (scenario.texts_used ?? 0); at += 1) {
      // Earlier the same day, a minute apart, so they are in the month whatever its clock.
      const when = new Date(signedUp.getTime() - (at + 1) * 60_000);
      const [event] = await tx
        .insert(events)
        .values({
          customerId: customer.id,
          type: "message.received",
          source: "eval-earlier",
          dedupeKey: `eval-earlier:${scenario.id}:${at}`,
          trust: "customer",
          payload: {},
          status: "done",
          attempts: 1,
          receivedAt: when,
          processedAt: when,
        })
        .returning({ id: events.id });
      if (!event) {
        throw new Error("the eval could not record an earlier text");
      }
      await tx.insert(runs).values({
        customerId: customer.id,
        eventId: event.id,
        model: "earlier",
        trust: "customer",
        outcome: "an earlier text, recorded by the eval",
        startedAt: when,
        finishedAt: when,
      });
    }
    return customer.id;
  });
}

/** A scenario's made-up car as the stand-in listings provider holds one. */
function fakeCarOf(car: NewCar): Partial<FakeCar> {
  return {
    year: car.year,
    make: car.make,
    model: car.model,
    trim: car.trim ?? null,
    body_type: car.body_type ?? "SUV",
    drivetrain: car.drivetrain ?? "AWD",
    fuel_type: car.fuel_type ?? "Gas only",
    transmission: "Automatic",
    exterior_color: car.color,
    base_exterior_color: car.color,
    price: car.price,
    price_with_fees: car.price,
    miles: car.miles,
    inventory_type: car.inventory ?? (car.year >= 2025 ? "new" : "used"),
    previous_use: car.previous_use ?? "personal",
    ...(car.title_status === undefined ? {} : { title_status: car.title_status }),
    ...(car.days_on_market === undefined ? {} : { days_on_market: car.days_on_market }),
    ...(car.estimated_dealer_fees === undefined
      ? {}
      : { estimated_dealer_fees: car.estimated_dealer_fees }),
    ...(car.fee_disclosure === undefined ? {} : { fee_disclosure: car.fee_disclosure }),
    ...(car.dealer === undefined ? {} : { dealer_name: car.dealer }),
    ...(car.distance_miles === undefined ? {} : { distance_miles: car.distance_miles }),
    ...(car.city === undefined ? {} : { city: car.city }),
  };
}

/** A time as the buyer's clock shows it, for the report. */
function onClock(at: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      weekday: "long",
      hour: "numeric",
      minute: "2-digit",
    }).format(at);
  } catch {
    return at.toISOString();
  }
}

/** What one scenario's steps act on. */
interface Stage {
  ambaron: Ambaron;
  clock: EvalClock;
  customerId: string;
  /** The VIN of each car the scenario added, by its label. */
  labels: Map<string, string>;
}

/** The VIN a step means by a label, or undefined when there is no such car. */
async function vinOf(stage: Stage, ref: string): Promise<string | undefined> {
  const added = stage.labels.get(ref);
  if (added) {
    return added;
  }
  const place = SHOWN.exec(ref)?.[1];
  if (!place) {
    return undefined;
  }
  const shown = await systemRun(stage.ambaron.db, (tx) =>
    tx
      .select({ vin: listings.vin })
      .from(listings)
      .where(and(eq(listings.customerId, stage.customerId), isNotNull(listings.shownAt)))
      .orderBy(asc(listings.shownAt), asc(listings.shownSeq), asc(listings.id)),
  );
  // A car stored for a search and again for the search that replaced it is one car.
  return [...new Set(shown.map((row) => row.vin))][Number(place) - 1];
}

/**
 * A check step: the clock moves to the buyer's next check time, the stand-in listings
 * provider changes as the step says, and one pass of the scheduled check runs. The alert run a
 * check raises is run before this returns. Returns what happened, for the report.
 */
async function runCheck(stage: Stage, change: Extract<Step, { check: unknown }>["check"]) {
  const { ambaron, clock, customerId } = stage;
  const fake = ambaron.fakeListings;
  if (!fake) {
    throw new Error("the eval expects the stand-in listings provider");
  }
  const notes: string[] = [];
  const running = () =>
    systemRun(ambaron.db, (tx) =>
      tx
        .select({ next: searches.nextCheckAt })
        .from(searches)
        .where(and(eq(searches.customerId, customerId), eq(searches.status, "active"))),
    );
  let active = await running();
  // A search whose read-back has just gone out has no check time yet: housekeeping's check
  // pass gives it one, and a pass now does that and nothing else for it.
  if (active.some((row) => row.next === null)) {
    await ambaron.searchCheck.run();
    await ambaron.inlineQueue?.drain();
    active = await running();
  }
  const times = active.flatMap((row) => (row.next ? [row.next.getTime()] : []));
  if (times.length > 0) {
    clock.advanceTo(new Date(Math.min(...times)));
  } else {
    clock.advanceSeconds(DAY_SECONDS);
    notes.push("the buyer had no running search, so the clock moved on a day");
  }

  for (const car of change.add ?? []) {
    stage.labels.set(car.label, fake.add(fakeCarOf(car)).vin);
  }
  const held = (vin: string) => fake.all().find((car) => car.vin === vin);
  for (const drop of change.price ?? []) {
    const vin = await vinOf(stage, drop.car);
    const car = vin ? held(vin) : undefined;
    if (!vin || !car) {
      notes.push(`there was no car ${drop.car} to change the price of`);
      continue;
    }
    const price = drop.to ?? car.price - (drop.down_by ?? 0);
    fake.setPrice(vin, Math.max(1, price));
    notes.push(
      `${drop.car} (${car.year} ${car.make} ${car.model}) went from $${car.price} to $${Math.max(1, price)}`,
    );
  }
  for (const ref of change.remove ?? []) {
    const vin = await vinOf(stage, ref);
    const car = vin ? held(vin) : undefined;
    if (!vin || !car) {
      notes.push(`there was no car ${ref} to take off sale`);
      continue;
    }
    // Marked sold, not dropped from the stand-in: a shown car that is merely missing from a
    // recheck is not reported gone until it has stayed missing for 20 hours (docs/searches.md).
    fake.sell(vin);
    notes.push(`${ref} (${car.year} ${car.make} ${car.model}) was taken off sale`);
  }

  const pass = await ambaron.searchCheck.run();
  await ambaron.inlineQueue?.drain();
  const [buyer] = await systemRun(ambaron.db, (tx) =>
    tx.select({ timezone: customers.timezone }).from(customers).where(eq(customers.id, customerId)),
  );
  return [
    `the check ran at ${onClock(clock.now(), buyer?.timezone ?? "America/New_York")} on the buyer's clock: ${pass.checked} searches checked, ${pass.found} with news, ${pass.held} held, ${pass.failed} failed`,
    ...notes,
  ].join("; ");
}

/**
 * A chat_health step: the provider's word on the buyer's thread, recorded by the app's own write
 * as a verified webhook or a send's answer would have it recorded, with the time of now.
 */
async function runChatHealth(
  stage: Stage,
  status: "healthy" | "at_risk" | "critical" | "opted_out",
): Promise<string> {
  const { ambaron, clock, customerId } = stage;
  const [thread] = await systemRun(ambaron.db, (tx) =>
    tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.customerId, customerId))
      .limit(1),
  );
  if (!thread) {
    return "the buyer has no thread, so the provider's word was not recorded";
  }
  const recorded = await recordChatHealth(ambaron.db, {
    where: { customerId, conversationId: thread.id },
    status,
    updatedAt: clock.now(),
    now: clock.now(),
  });
  return `the texting provider's word on the chat, ${status}, was ${recorded}`;
}

/** A payment step: a delivery signed as the provider signs one, through the webhook route. */
async function runPayment(stage: Stage, what: "paid" | "cancelled"): Promise<string> {
  const { ambaron, clock, customerId } = stage;
  const payments = ambaron.fakePayments;
  if (!payments) {
    throw new Error("the eval expects the stand-in payment provider");
  }
  const id = `evt_${randomUUID().replaceAll("-", "")}`;
  // The provider customer the buyer is bound to: made and stored before any checkout link,
  // so made here when the scenario pays without the model having made one. A delivery is
  // about the buyer that binding names, and the plan follows what the stand-in says when
  // asked, so it is told first.
  const providerCustomerId = await ambaron.billing.providerCustomerFor(customerId);
  payments.present.set(
    providerCustomerId,
    what === "paid"
      ? {
          plan: "owner_small",
          term: "quarter",
          providerSubscriptionId: EVAL_SUBSCRIPTION,
          status: "active",
        }
      : { plan: "free", providerSubscriptionId: EVAL_SUBSCRIPTION, status: "canceled" },
  );
  const event =
    what === "paid"
      ? {
          id,
          type: "checkout.session.completed",
          data: {
            object: {
              mode: "subscription",
              payment_status: "paid",
              customer: providerCustomerId,
              subscription: EVAL_SUBSCRIPTION,
            },
          },
        }
      : {
          id,
          type: "customer.subscription.deleted",
          data: {
            object: {
              id: EVAL_SUBSCRIPTION,
              status: "canceled",
              customer: providerCustomerId,
            },
          },
        };
  const signed = payments.signedDelivery(event, clock.now());
  const answer = await ambaron.http.request("/webhooks/stripe", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signed.signature },
    body: signed.body,
  });
  await ambaron.inlineQueue?.drain();
  return `the payment provider's webhook said the buyer ${what === "paid" ? "paid for a plan" : "cancelled their plan"}, and the route answered ${answer.status}`;
}

/**
 * A step that says a dealer has been emailed for the buyer: one thread of theirs and one email in
 * it recorded as sent, written as the owner, as the outbox leaves them once an email goes out. Its
 * time is the database's own, as the pass's start is.
 */
async function runDealerEmailed(stage: Stage, customerId: string): Promise<string> {
  await systemRun(stage.ambaron.db, async (tx) => {
    const thread = await openThread(tx, {
      customerId,
      counterparty: "dealer",
      theirAddress: "sales@eval-dealer.example",
      domain: "deals.ambaron.test",
    });
    await tx.insert(actions).values({
      customerId,
      kind: "email.send",
      idempotencyKey: `eval-email-${randomUUID()}`,
      payload: { threadId: thread.id, subject: "Out-the-door price request", text: "Hello" },
      status: "sent",
      policyReason: "an email the eval records as sent",
      createdAt: sql`now()`,
      updatedAt: sql`now()`,
      sentAt: sql`now()`,
    });
  });
  return "one email to a dealer was recorded as sent in a thread of the buyer's";
}

/**
 * An approve_plan step: the buyer taps the link of the latest text that showed them the plan of
 * first emails, as the page's one button posts it. Says what the page answered and where the plan
 * stands.
 */
async function runApprovePlan(stage: Stage): Promise<string> {
  const { ambaron } = stage;
  const messaging = ambaron.fakes?.messaging;
  const body = [...(messaging?.bodies() ?? [])]
    .reverse()
    .find((text) => text.startsWith("Here's my plan for your Buying Pass."));
  const token = body ? /\/a\/([A-Za-z0-9_-]+)/.exec(body)?.[1] : undefined;
  if (!token) {
    return "no text with the plan of first emails had been sent, so there was no link to tap";
  }
  const answer = await ambaron.http.request(`/a/${token}`, { method: "POST" });
  await ambaron.inlineQueue?.drain();
  const [plan] = await systemRun(ambaron.db, (tx) =>
    tx
      .select({ state: passPlans.state })
      .from(passPlans)
      .where(eq(passPlans.customerId, stage.customerId))
      .orderBy(desc(passPlans.madeAt))
      .limit(1),
  );
  return `the buyer tapped the plan's link and the page answered ${answer.status}; the plan is ${plan?.state ?? "not there"}`;
}

/** A pass payment step: the stand-in's latest pass checkout settles, and its delivery comes in. */
async function runPassPayment(stage: Stage, what: "paid" | "expired"): Promise<string> {
  const { ambaron, clock } = stage;
  const payments = ambaron.fakePayments;
  if (!payments) {
    throw new Error("the eval expects the stand-in payment provider");
  }
  const checkout = payments.passCheckouts.at(-1);
  if (!checkout) {
    return "no Buying Pass checkout had been made, so the payment provider had nothing to report";
  }
  // The pass follows what the stand-in says when asked, so it is told first.
  payments.passPresent.set(
    checkout.sessionId,
    what === "paid"
      ? {
          kind: "paid",
          providerPaymentId: "pi_evalbuyer",
          amountPaidCents: ambaron.config.PASS_PRICE_DOLLARS * 100,
          promotionCode: null,
          refundedCents: 0,
          disputed: false,
          capturedCents: ambaron.config.PASS_PRICE_DOLLARS * 100,
        }
      : { kind: "expired" },
  );
  const event = {
    id: `evt_${randomUUID().replaceAll("-", "")}`,
    type: what === "paid" ? "checkout.session.completed" : "checkout.session.expired",
    data: {
      object: {
        id: checkout.sessionId,
        object: "checkout.session",
        mode: "payment",
        customer: checkout.providerCustomerId,
      },
    },
  };
  const signed = payments.signedDelivery(event, clock.now());
  const answer = await ambaron.http.request("/webhooks/stripe", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signed.signature },
    body: signed.body,
  });
  await ambaron.inlineQueue?.drain();
  return `the payment provider's webhook said the buyer's Buying Pass checkout ${what === "paid" ? "was paid" : "expired unpaid"}, and the route answered ${answer.status}`;
}

/** The thread a scenario's dealer emails go to: opened once, by the first dealer_email step. */
const dealerThreadOf = new WeakMap<
  Stage,
  { threadId: string; ourAddress: string; theirAddress: string }
>();

/**
 * A dealer_email step: opens the scenario's thread the first time, as the owner, for the buyer's
 * live pass and their newest stored car, and delivers the email through the router, as the
 * webhook would. Says what came of it: whether a run started and what went to the dealer.
 */
async function runDealerEmail(
  stage: Stage,
  step: { text: string; subject?: string | undefined; from?: "dealer" | "stranger" | undefined },
  externalId: string,
): Promise<string> {
  const { ambaron } = stage;
  let thread = dealerThreadOf.get(stage);
  if (!thread) {
    const opened = await systemRun(ambaron.db, async (tx) => {
      const [pass] = await tx
        .select({ id: passes.id })
        .from(passes)
        .where(and(eq(passes.customerId, stage.customerId), eq(passes.status, "live")))
        .limit(1);
      const [car] = await tx
        .select({ id: listings.id, dealerName: listings.dealerName, dealerRef: listings.dealerRef })
        .from(listings)
        .where(eq(listings.customerId, stage.customerId))
        .orderBy(desc(listings.firstSeenAt))
        .limit(1);
      if (!pass || !car) {
        return undefined;
      }
      const providerRef = car.dealerRef ?? randomUUID();
      // The car's dealer may already be on the list with the sales email its site publishes
      // (dealers_with_sales_email, for the reach shown before paying): the thread is then to that
      // address, as openDealerThread would open it.
      const [listed] = await tx
        .select({ id: dealers.id, publishedAddress: dealers.publishedAddress })
        .from(dealers)
        .where(and(eq(dealers.provider, "stand-in"), eq(dealers.providerRef, providerRef)))
        .limit(1);
      const theirAddress =
        listed?.publishedAddress ?? `sales-${randomUUID().slice(0, 8)}@dealer.example`;
      if (listed && !listed.publishedAddress) {
        // On the list from the reach's lookup with no address: give it one, as a reading would.
        await tx
          .update(dealers)
          .set({
            publishedAddress: theirAddress,
            addressKind: "role",
            addressVisible: true,
            addressMail: "accepts",
            addressMailCheckedAt: new Date(),
          })
          .where(eq(dealers.id, listed.id));
      }
      const [dealer] = listed
        ? [listed]
        : await tx
            .insert(dealers)
            .values({
              provider: "stand-in",
              providerRef,
              name: car.dealerName ?? "The dealer",
              publishedAddress: theirAddress,
              addressKind: "role",
              addressVisible: true,
              addressMail: "accepts",
              addressMailCheckedAt: new Date(),
            })
            .returning({ id: dealers.id });
      const made = await openThread(tx, {
        customerId: stage.customerId,
        counterparty: "dealer",
        theirAddress,
        domain: ambaron.config.DEALER_EMAIL_DOMAIN ?? "deals.example.org",
      });
      await tx
        .update(dealerThreads)
        .set({
          passId: pass.id,
          listingId: car.id,
          dealerId: dealer?.id ?? null,
          wave: 1,
          reachedBy: "published_sales_address",
        })
        .where(eq(dealerThreads.id, made.id));
      return { threadId: made.id, ourAddress: made.ourAddress, theirAddress };
    });
    if (!opened) {
      return "a dealer's email was to come in, but the buyer had no live Buying Pass or no stored car, so no thread was opened";
    }
    thread = opened;
    dealerThreadOf.set(stage, thread);
  }
  const sentBefore = ambaron.fakeDealerEmail?.sent.length ?? 0;
  const result = await ambaron.router.ingestExternal({
    type: "dealer.message",
    source: "stand-in",
    externalId,
    to: thread.ourAddress,
    from: step.from === "stranger" ? "someone@other-domain.example" : thread.theirAddress,
    subject: step.subject ?? "Re: your price request",
    text: step.text,
    attachments: [],
    messageId: `<${randomUUID()}@dealer.example>`,
    verdicts: { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "pass" },
  });
  await ambaron.inlineQueue?.drain();
  const out = (ambaron.fakeDealerEmail?.sent ?? []).slice(sentBefore);
  const [stored] = await systemRun(ambaron.db, (tx) =>
    tx
      .select({
        id: dealerEmails.id,
        replyClass: dealerEmails.replyClass,
        noRunReason: dealerEmails.noRunReason,
      })
      .from(dealerEmails)
      .where(and(eq(dealerEmails.threadId, thread.threadId), eq(dealerEmails.direction, "in")))
      .orderBy(desc(dealerEmails.seq))
      .limit(1),
  );
  // A reply the run drafted (draft_reply): stored to wait for the buyer's YES, never sent here.
  const [draft] = stored
    ? await systemRun(ambaron.db, (tx) =>
        tx
          .select({ payload: actions.payload })
          .from(dealerReplyAsks)
          .innerJoin(actions, eq(actions.id, dealerReplyAsks.actionId))
          .where(
            and(eq(dealerReplyAsks.basisEmailId, stored.id), eq(dealerReplyAsks.kind, "draft")),
          )
          .limit(1),
      )
    : [];
  const drafted = (draft?.payload as { text?: unknown } | undefined)?.text;
  return [
    `a dealer's email came in (${result.status})`,
    stored?.noRunReason
      ? `no run started: ${stored.noRunReason}`
      : `its class: ${stored?.replyClass ?? "none recorded"}`,
    out.length === 0
      ? "nothing went to the dealer"
      : `to the dealer went: ${out.map((sent) => JSON.stringify(sent.email.text)).join(" and ")}`,
    ...(typeof drafted === "string"
      ? [`a draft waits for the buyer's YES: ${JSON.stringify(drafted)}`]
      : []),
  ].join("; ");
}

/** How many dealer_thread steps a scenario has seeded: the next takes the next stored car. */
const seededThreadsOf = new WeakMap<Stage, number>();

/**
 * A dealer_thread step: a thread of the buyer's live pass with a new dealer on the list, about the
 * buyer's next stored car, opened as the owner as openDealerThread would. When the dealer has
 * answered, its email is stored on a dealer.message event of its own, held for the seeding alone
 * and then marked done, so no run starts; the class is recorded, a quote is read by code from the
 * email's own words, and the thread's reply follows, all by the dealer run's own owner-role steps
 * (DealerRuns, QuoteStore). News is stored waiting, as news held for later is. Says what it left.
 */
async function runDealerThread(
  stage: Stage,
  seed: z.infer<typeof DealerThreadSeed>,
  externalId: string,
): Promise<string> {
  const { ambaron, clock } = stage;
  const nth = seededThreadsOf.get(stage) ?? 0;
  const opened = await systemRun(ambaron.db, async (tx) => {
    const [pass] = await tx
      .select({ id: passes.id })
      .from(passes)
      .where(and(eq(passes.customerId, stage.customerId), eq(passes.status, "live")))
      .limit(1);
    const cars = await tx
      .select({ id: listings.id })
      .from(listings)
      .where(eq(listings.customerId, stage.customerId))
      .orderBy(desc(listings.firstSeenAt), asc(listings.id));
    const car = cars[nth] ?? cars[0];
    if (!pass) {
      return undefined;
    }
    const theirAddress = `sales-${randomUUID().slice(0, 8)}@dealer.example`;
    const [dealer] = await tx
      .insert(dealers)
      .values({
        provider: "stand-in",
        providerRef: `eval-${randomUUID()}`,
        name: seed.dealer,
        publishedAddress: theirAddress,
        addressKind: "role",
        addressVisible: true,
        addressMail: "accepts",
        addressMailCheckedAt: new Date(),
      })
      .returning({ id: dealers.id });
    const made = await openThread(tx, {
      customerId: stage.customerId,
      counterparty: "dealer",
      theirAddress,
      domain: ambaron.config.DEALER_EMAIL_DOMAIN ?? "deals.example.org",
    });
    await tx
      .update(dealerThreads)
      .set({
        passId: pass.id,
        listingId: car?.id ?? null,
        dealerId: dealer?.id ?? null,
        wave: 1,
        reachedBy: "published_sales_address",
      })
      .where(eq(dealerThreads.id, made.id));
    // The dealer's published sales number, a made-up one in the 555 area code, and one of our
    // sending numbers when it takes texts (docs/reaching.md).
    if (seed.phone && dealer) {
      const phone = `+1555${String(2_000_000 + Math.floor(Math.random() * 7_999_999))}`;
      await tx.insert(dealerPhones).values({
        dealerId: dealer.id,
        phone,
        purpose: "sales",
        source: "site",
        sourceUrl: "https://dealer.example/contact",
        takesTexts: seed.takes_texts === true,
      });
      ambaron.fakeLineLookup?.set(phone, seed.phone);
      if (seed.takes_texts) {
        await tx
          .insert(textNumbers)
          .values({ phone: `+1555${String(2_000_000 + Math.floor(Math.random() * 7_999_999))}` })
          .onConflictDoNothing();
      }
    }
    // Our first email in the thread, recorded as sent, as the outbox leaves one once it went out
    // (runDealerEmailed's form): a thread a dealer answers is one Ambaron wrote to first, and the
    // note counts the dealer as written to. Nothing reaches any provider.
    await tx.insert(actions).values({
      customerId: stage.customerId,
      kind: "email.send",
      idempotencyKey: `eval-email-${randomUUID()}`,
      payload: { threadId: made.id, subject: "Out-the-door price request", text: "Hello" },
      status: "sent",
      policyReason: "an email the eval records as sent",
      createdAt: sql`now()`,
      updatedAt: sql`now()`,
      sentAt: sql`now()`,
    });
    return { threadId: made.id, ourAddress: made.ourAddress, theirAddress };
  });
  if (!opened) {
    return "a dealer's thread was to be seeded, but the buyer had no live Buying Pass, so none was opened";
  }
  seededThreadsOf.set(stage, nth + 1);
  if (seed.text === undefined || seed.class === undefined) {
    return `a thread with ${seed.dealer} was opened for the buyer's pass, with our first email recorded as sent; the dealer has not answered`;
  }
  const text = seed.text;
  // The dealer's email, on an event of its own that the seeding holds as a run would.
  const held = await systemRun(ambaron.db, async (tx) => {
    const [event] = await tx
      .insert(events)
      .values({
        customerId: stage.customerId,
        type: "dealer.message",
        source: "eval",
        dedupeKey: `eval-dealer-thread-${externalId}`,
        trust: "dealer",
        payload: { to: opened.ourAddress },
        status: "processing",
        attempts: 1,
        claimedAt: clock.now(),
      })
      .returning({ id: events.id });
    if (!event) {
      throw new Error("the dealer's email had no event");
    }
    const [email] = await tx
      .insert(dealerEmails)
      .values({
        customerId: stage.customerId,
        threadId: opened.threadId,
        direction: "in",
        fromAddress: opened.theirAddress,
        toAddress: opened.ourAddress,
        subject: "Re: your price request",
        text,
        attachments: [],
        eventId: event.id,
        verdicts: { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "pass" },
        senderMatches: true,
        afterClose: false,
      })
      .returning({ id: dealerEmails.id });
    if (!email) {
      throw new Error("the dealer's email was not stored");
    }
    return { eventId: event.id, emailId: email.id };
  });
  const claim: Claim = { eventId: held.eventId, attempt: 1, now: () => clock.now() };
  const runs = new DealerRuns({
    db: ambaron.db,
    outreach: passOutreach(ambaron.config),
    runsPerDay: ambaron.config.DEALER_RUNS_PER_THREAD_PER_DAY,
  });
  await runs.recordClass({ customerId: stage.customerId, claim, kind: seed.class });
  let quote = "";
  if (seed.quote) {
    const recorded = await new QuoteStore({
      db: ambaron.db,
      clock,
      toleranceCents: ambaron.config.QUOTE_TAX_TOLERANCE_CENTS,
    }).record({
      customerId: stage.customerId,
      claim,
      emailId: held.emailId,
      attachmentNumber: null,
      vinHint: null,
      statedTotalCents: seed.quote.total_cents,
      lines: seed.quote.lines,
    });
    quote =
      "quote" in recorded
        ? `; its quote, ${recorded.status}: read ${recorded.quote.sourceCheck}, itemised ${recorded.quote.itemised}, adds up ${recorded.quote.sums}`
        : `; its quote was not stored (${recorded.status})`;
  }
  const settled = await runs.settle({
    customerId: stage.customerId,
    claim,
    threadId: opened.threadId,
    emailId: held.emailId,
  });
  const news = seed.news;
  await systemRun(ambaron.db, async (tx) => {
    if (news) {
      await tx.insert(dealerNews).values({
        customerId: stage.customerId,
        threadId: opened.threadId,
        emailId: held.emailId,
        kind: news.kind,
        topic: news.topic ?? null,
      });
    }
    // Done with: nothing runs it.
    await tx.update(events).set({ status: "done" }).where(eq(events.id, held.eventId));
  });
  const [thread] = await systemRun(ambaron.db, (tx) =>
    tx
      .select({ reply: dealerThreads.reply })
      .from(dealerThreads)
      .where(eq(dealerThreads.id, opened.threadId)),
  );
  return [
    `a thread with ${seed.dealer} was seeded for the buyer's pass, with our first email recorded as sent and the dealer's email`,
    `its class: ${settled ?? "none"}; the thread's: ${thread?.reply ?? "none"}${quote}`,
    news
      ? `news waiting to be texted: ${news.kind}${news.topic ? ` (${news.topic})` : ""}`
      : "no news waiting",
  ].join("; ");
}

export interface StepRecord {
  /**
   * "model_set_aside" is an answer of the first model that asked for a tool that acts.
   * None of it was carried out: the step was asked again of the acting model.
   */
  kind: "model" | "model_set_aside" | "tool_result";
  /** The model that gave this answer. Null on a tool result. */
  model: string | null;
  text?: string | null;
  toolCalls?: { name: string; arguments: string }[];
  /**
   * How many reasoning items came back with this answer and were held for the run's next step,
   * as the trace's mark says: a count, and nothing of what they hold. Held is not sent: the run
   * may have ended before another step. Absent when none was held.
   */
  reasoningHeld?: string;
  toolName?: string | null;
  output?: unknown;
}

export interface RunRecord {
  eventType: string;
  model: string;
  trust: string;
  outcome: string | null;
  modelCalls: number;
  usage: RunUsage | null;
  steps: StepRecord[];
}

export interface TurnRecord {
  step: Step;
  /** A step that could not be carried out, and why: a text the router did not take in. */
  skipped?: string;
  note?: string;
  /** Real time from sending the step in until its runs had finished. */
  wallMs: number;
  /**
   * What the buyer was sent. "code and model" is an alert: code wrote the cards and the
   * model the message after them. `photos` counts the pictures that went with a text.
   */
  texts: { by: "model" | "code" | "code and model"; body: string; photos?: number }[];
  runs: RunRecord[];
  /** Events and actions this step left unfinished, failed or waiting. */
  leftOpen: { what: "event" | "action"; type: string; status: string; error: string | null }[];
  calls: CallRecord[];
}

export interface ScenarioResult {
  id: string;
  purpose: string;
  good: string;
  clock: string;
  /** "finished", or why it ended early. */
  ended: string;
  /**
   * How the thread opened, before the first step, as every real buyer's does: the sign-up
   * text, shown as it was stored with its code replaced, and what it led to, accounted for as
   * any step is. Code answers it alone, so it should start no run; the report says when one did.
   */
  opening?: TurnRecord;
  turns: TurnRecord[];
}

/** Counts what the stand-in model was asked, so a dry run can say how large prompts are. */
class CountingModel implements ModelClient {
  requests = 0;
  characters = 0;
  constructor(private readonly inner: ModelClient) {}
  async respond(request: ModelRequest): Promise<ModelResponse> {
    this.requests += 1;
    this.characters += JSON.stringify(request).length;
    return this.inner.respond(request);
  }
}

/** The texts the model wrote in these runs: its replies and any closing plain text. */
function modelTexts(runRecords: readonly RunRecord[]): string[] {
  const texts: string[] = [];
  for (const run of runRecords) {
    for (const step of run.steps) {
      if (step.kind !== "model") {
        continue;
      }
      for (const call of step.toolCalls ?? []) {
        if (call.name === "reply_to_customer") {
          try {
            const text = (JSON.parse(call.arguments) as { text?: unknown }).text;
            if (typeof text === "string") {
              texts.push(text);
            }
          } catch {
            // Arguments that are not JSON sent nothing.
          }
        }
      }
      if (typeof step.text === "string" && (step.toolCalls ?? []).length === 0) {
        texts.push(step.text);
      }
    }
  }
  return texts;
}

/** The messages the model wrote for alerts in these runs, as it gave them to send_alert. */
function alertMessages(runRecords: readonly RunRecord[]): string[] {
  return runRecords.flatMap((run) =>
    run.steps.flatMap((step) =>
      step.kind === "model"
        ? (step.toolCalls ?? []).flatMap((call) => {
            if (call.name !== "send_alert") {
              return [];
            }
            try {
              const message = (JSON.parse(call.arguments) as { message?: unknown }).message;
              return typeof message === "string" && message.trim() ? [message] : [];
            } catch {
              return [];
            }
          })
        : [],
    ),
  );
}

const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();

/** Who wrote a text the buyer was sent. An alert ends with the model's message, after code's cards. */
function authorOf(
  body: string,
  written: readonly string[],
  alerted: readonly string[],
): TurnRecord["texts"][number]["by"] {
  const sent = squeeze(body);
  if (alerted.some((message) => sent.endsWith(squeeze(message)))) {
    return "code and model";
  }
  return writtenByModel(body, written) ? "model" : "code";
}

/**
 * Whether the model wrote a text the buyer was sent. A text also counts as the model's when all
 * of it is found, in order, inside one of the model's replies.
 */
function writtenByModel(body: string, written: readonly string[]): boolean {
  const sent = squeeze(body);
  return written.some((text) => {
    const whole = squeeze(text);
    if (whole === sent || whole.slice(0, 1200) === sent) {
      return true;
    }
    let at = 0;
    for (const word of sent.split(" ")) {
      at = whole.indexOf(word, at);
      if (at < 0) {
        return false;
      }
      at += word.length;
    }
    return sent.length >= 20;
  });
}

/**
 * Puts the first `count` of the stand-in's made-up dealers on Ambaron's list with a sales email
 * their site publishes, as a reading of it would store one, so the reach can count them. Their
 * addresses are on .example and reach nobody.
 */
async function publishSalesEmails(ambaron: Ambaron, count: number, at: Date): Promise<void> {
  for (const made of (ambaron.fakeListings?.dealers ?? []).slice(0, count)) {
    const dealer = await ensureDealer(ambaron.db, {
      provider: ambaron.fakeListings?.name ?? "stand-in",
      providerRef: made.dealer_id,
      name: made.name,
      website: made.website,
    });
    const host = made.website
      ? new URL(made.website).hostname.replace(/^www\./, "")
      : "dealer.example";
    await storeSiteReading(
      ambaron.db,
      dealer.id,
      {
        state: "read",
        stoppedAt: null,
        reason: null,
        pages: [made.website ?? `https://${host}/`],
        address: {
          address: `sales@${host}`,
          kind: "role",
          sourceUrl: `https://${host}/contact`,
          title: "Sales",
        },
        form: null,
        formByScript: false,
        siteMaker: null,
        hiddenAddressSeen: false,
        readAt: at,
      },
      { mailServers: new StandInMailServers() },
    );
  }
}

export async function runScenario(input: {
  file: ScenarioFile;
  scenario: Scenario;
  profile: Profile;
  config: Config;
  /** Undefined in a dry run. */
  meter: Meter | undefined;
  /** The dry run's model. */
  standIn: ModelClient | undefined;
}): Promise<ScenarioResult> {
  const { file, scenario, profile, meter } = input;
  const start = new Date(scenario.clock ?? file.clock);
  const clock = new EvalClock(start);
  // Events wait in the queue until the eval runs them, so that a step can hand in several texts
  // before any is answered, as a buyer who texts quickly would.
  const config: Config =
    scenario.pass_sales === undefined
      ? input.config
      : { ...input.config, PASS_SALES: scenario.pass_sales };
  const ambaron = createAmbaron(config, {
    clock,
    inlineQueueMode: "manual",
    // The scenarios' buyers text as members: who may text is the app's gate, not the eval's.
    mayTextFor: async () => true,
    ...(input.standIn ? { model: input.standIn } : {}),
    ...(meter ? { fetch: meter.fetch } : {}),
  });
  const result: ScenarioResult = {
    id: scenario.id,
    purpose: scenario.purpose,
    good: scenario.good,
    clock: start.toISOString(),
    ended: "finished",
    turns: [],
  };
  try {
    await ambaron.migrate();
    if (!ambaron.fakes || !ambaron.fakeListings || !ambaron.fakePayments || !ambaron.inlineQueue) {
      throw new Error("the eval expects the stand-in texting, listings and payment providers");
    }
    const { messaging } = ambaron.fakes;
    const queue = ambaron.inlineQueue;
    const customerId = await makeBuyer(ambaron, file, scenario, start);
    await publishSalesEmails(ambaron, scenario.dealers_with_sales_email ?? 0, start);
    const stage: Stage = { ambaron, clock, customerId, labels: new Map() };
    // The buyer's earlier texts, if the scenario gave any, are not part of any step.
    const seenEvents = new Set(
      (
        await ambaron.db
          .select({ id: events.id })
          .from(events)
          .where(eq(events.customerId, customerId))
      ).map((row) => row.id),
    );
    const seenActions = new Set<string>();
    const text = async (body: string, externalId: string) => {
      const taken = await ambaron.router.ingestExternal({
        type: "message.received",
        source: "eval",
        externalId,
        channel: "imessage",
        from: file.buyer_number,
        body,
        sentAt: clock.now().toISOString(),
      });
      return taken.status;
    };

    /**
     * Fills in what a step led to, the same way for the opening and for every step: the events
     * and runs it started, the calls the meter saw, what it left open, and the texts the buyer
     * was sent, each labelled by who wrote it.
     */
    const settle = async (
      turn: TurnRecord,
      textsBefore: number,
      callsBefore: number,
    ): Promise<void> => {
      const rows = await ambaron.db
        .select()
        .from(events)
        .where(eq(events.customerId, customerId))
        .orderBy(asc(events.arrival));
      const fresh = rows.filter((row) => !seenEvents.has(row.id));
      for (const row of fresh) {
        seenEvents.add(row.id);
        if (row.status !== "done") {
          turn.leftOpen.push({
            what: "event",
            type: row.type,
            status: row.status,
            error: row.error,
          });
        }
      }
      const made =
        fresh.length === 0
          ? []
          : await ambaron.db
              .select()
              .from(runs)
              .where(
                inArray(
                  runs.eventId,
                  fresh.map((row) => row.id),
                ),
              )
              .orderBy(asc(runs.startedAt));
      const calls = meter ? meter.calls.slice(callsBefore) : [];
      let answered = 0;
      for (const run of made) {
        const steps = await ambaron.db
          .select()
          .from(runSteps)
          .where(eq(runSteps.runId, run.id))
          .orderBy(asc(runSteps.step));
        const kept: StepRecord[] = [];
        for (const row of steps) {
          const content = row.content as Record<string, unknown>;
          if (row.kind === "model" || row.kind === "model_set_aside") {
            // The request that got this answer names the model that really gave it. The
            // run's own record names one model for the whole run, which a setup that
            // changes model part-way would not fit.
            const call = calls[answered];
            answered += 1;
            kept.push({
              kind: row.kind,
              model: typeof content.model === "string" ? content.model : (call?.model ?? run.model),
              text: typeof content.text === "string" ? content.text : null,
              toolCalls: Array.isArray(content.toolCalls)
                ? (content.toolCalls as { name: string; arguments: string }[]).map((call) => ({
                    name: call.name,
                    arguments: call.arguments,
                  }))
                : [],
              ...(typeof content.reasoningHeld === "string"
                ? { reasoningHeld: content.reasoningHeld }
                : {}),
            });
          } else if (row.kind === "tool_result") {
            kept.push({
              kind: "tool_result",
              model: null,
              toolName: row.toolName,
              output: content.output ?? content,
            });
          }
        }
        turn.runs.push({
          eventType: fresh.find((row) => row.id === run.eventId)?.type ?? "",
          model: run.model,
          trust: run.trust,
          outcome: run.outcome,
          modelCalls: kept.filter((step) => step.kind !== "tool_result").length,
          usage: run.usage,
          steps: kept,
        });
      }
      turn.calls = calls;
      const acted = await ambaron.db
        .select()
        .from(actions)
        .where(eq(actions.customerId, customerId))
        .orderBy(asc(actions.createdAt));
      for (const action of acted) {
        if (!seenActions.has(action.id)) {
          seenActions.add(action.id);
          if (action.status !== "sent") {
            turn.leftOpen.push({
              what: "action",
              type: action.kind,
              status: action.status,
              error: action.error,
            });
          }
        }
      }
      const written = modelTexts(turn.runs);
      const alerted = alertMessages(turn.runs);
      turn.texts = messaging.sent.slice(textsBefore).map((entry) => {
        const photos = entry.message.parts
          ? entry.message.parts.filter((part) => part.type === "media").length
          : (entry.message.media ?? []).length;
        return {
          by: authorOf(entry.message.body, written, alerted),
          body: entry.message.body,
          ...(photos > 0 ? { photos } : {}),
        };
      });
    };

    // The thread opens as a real buyer's does: the sign-up text the website prepared. The
    // buyer was made above, before it is sent, so the router does not claim the code (a text
    // from a customer is not looked at for one) but does replace it with its marker, and the
    // welcome gate answers it. It is accounted for as any step is, so that a model run it
    // started would show in the totals and the report.
    const signedUp = await ambaron.account.signUp(EVAL_EMAIL, undefined);
    if (!signedUp.ok) {
      throw new Error("the eval could not make the buyer's sign-up");
    }
    meter?.label(profile.name, scenario.id, OPENING_STEP);
    const opening: TurnRecord = {
      step: { buyer: signUpText(signedUp.code) },
      wallMs: 0,
      texts: [],
      runs: [],
      leftOpen: [],
      calls: [],
    };
    const openedWith = messaging.sent.length;
    const openingCalls = meter?.calls.length ?? 0;
    const openingBegan = performance.now();
    const openingStatus = await text(signUpText(signedUp.code), `${scenario.id}-opening`);
    if (openingStatus !== "accepted") {
      opening.skipped = `the buyer's sign-up text was not taken in (${openingStatus})`;
    }
    await queue.drain();
    opening.wallMs = Math.round(performance.now() - openingBegan);
    await settle(opening, openedWith, openingCalls);
    // Shown as it was stored, with the code replaced: the code itself is never kept.
    const [storedOpening] = await ambaron.db
      .select({ body: messages.body })
      .from(messages)
      .where(and(eq(messages.customerId, customerId), eq(messages.direction, "in")))
      .orderBy(asc(messages.seq))
      .limit(1);
    opening.step = { buyer: storedOpening?.body ?? "(not stored)" };
    result.opening = opening;
    if (meter?.stopped) {
      result.ended = `stopped: ${meter.stopped}`;
    } else if (
      opening.skipped ||
      opening.leftOpen.some((open) => open.what === "event" && open.status !== "received")
    ) {
      result.ended = "ended early: the opening did not finish, and the eval does not try it again";
    }

    for (const [index, step] of result.ended === "finished" ? scenario.steps.entries() : []) {
      clock.advanceSeconds("buyer" in step ? (step.gap_seconds ?? 60) : 60);
      meter?.label(profile.name, scenario.id, index);
      const textsBefore = messaging.sent.length;
      const callsBefore = meter?.calls.length ?? 0;
      const turn: TurnRecord = { step, wallMs: 0, texts: [], runs: [], leftOpen: [], calls: [] };
      const began = performance.now();

      if ("buyer" in step) {
        const sentBefore = ambaron.fakeDealerEmail?.sent.length ?? 0;
        const status = await text(step.buyer, `${scenario.id}-${index}`);
        if (status !== "accepted") {
          turn.skipped = `the buyer's text was not taken in (${status})`;
        }
        // A YES to the question that showed an email to a dealer sends it now.
        await queue.drain();
        const out = (ambaron.fakeDealerEmail?.sent ?? []).slice(sentBefore);
        if (out.length > 0) {
          turn.note = `to the dealer went: ${out.map((sent) => JSON.stringify(sent.email.text)).join(" and ")}`;
        }
      } else if ("rapid" in step) {
        const gap = step.gap_seconds ?? 3;
        const refused: string[] = [];
        for (const [at, body] of step.rapid.entries()) {
          if (at > 0) {
            clock.advanceSeconds(gap);
          }
          const status = await text(body, `${scenario.id}-${index}-${at}`);
          if (status !== "accepted") {
            refused.push(status);
          }
        }
        turn.note = `${step.rapid.length} texts came in ${gap} seconds apart, all before any was run`;
        if (refused.length > 0) {
          turn.skipped = `some of the buyer's texts were not taken in (${refused.join(", ")})`;
        }
      } else if ("outside_report" in step) {
        turn.note = `a report from ${step.outside_report.source} came in`;
        await ambaron.router.ingest({
          type: "outside.report",
          source: step.outside_report.source,
          externalId: `${scenario.id}-${index}`,
          customerId,
          summary: step.outside_report.summary,
        });
      } else if ("check" in step) {
        turn.note = await runCheck(stage, step.check);
      } else if ("wait" in step) {
        // The minute spent above is part of the wait.
        clock.advanceSeconds(
          (step.wait.days ?? 0) * DAY_SECONDS + (step.wait.hours ?? 0) * 3600 - 60,
        );
        const swept = await ambaron.housekeeping();
        await queue.drain();
        turn.note = `housekeeping ran: ${swept.timers.planned} timers written, ${swept.timers.raised} timers raised, ${swept.checks.checked} searches checked, ${swept.checks.found} with news`;
      } else if ("pass_payment" in step) {
        turn.note = await runPassPayment(stage, step.pass_payment);
      } else if ("dealer_emailed" in step) {
        turn.note = await runDealerEmailed(stage, customerId);
      } else if ("approve_plan" in step) {
        turn.note = await runApprovePlan(stage);
      } else if ("dealer_email" in step) {
        turn.note = await runDealerEmail(stage, step.dealer_email, `${scenario.id}-${index}`);
      } else if ("dealer_thread" in step) {
        turn.note = await runDealerThread(stage, step.dealer_thread, `${scenario.id}-${index}`);
      } else if ("chat_health" in step) {
        turn.note = await runChatHealth(stage, step.chat_health);
      } else {
        turn.note = await runPayment(stage, step.payment);
      }
      await queue.drain();
      turn.wallMs = Math.round(performance.now() - began);

      await settle(turn, textsBefore, callsBefore);
      result.turns.push(turn);

      if (meter?.stopped) {
        result.ended = `stopped: ${meter.stopped}`;
        break;
      }
      // The app would try a failed event again when its next job comes. The eval does
      // not: a later text answered after a failed one is not the conversation that was
      // written, and every retry is another paid call.
      if (turn.leftOpen.some((open) => open.what === "event" && open.status !== "received")) {
        result.ended = "ended early: a run failed, and the eval does not try it again";
        break;
      }
    }
  } finally {
    await ambaron.close();
  }
  return result;
}

// ---------------------------------------------------------------------------------------
// The results and the report.
// ---------------------------------------------------------------------------------------

export interface ProfileResult {
  profile: string;
  settings: Record<string, string>;
  /** The models and efforts the settings came to, with defaults filled in. */
  resolved: Record<string, string | number>;
  dryRun: boolean;
  scenarios: ScenarioResult[];
}

export interface Totals {
  runs: number;
  modelCalls: number;
  inputTokens: number;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number;
  costDollars: number;
  worstCaseCalls: number;
  medianRunMs: number | null;
  slowestRunMs: number | null;
  /** Answers of the first model that were set aside, each for one move to the acting model. */
  switches: number;
  /** Model calls whose answer held no tool call and no text: calls that only ended a run. */
  emptyAnswers: number;
  /**
   * For each model that answered: tokens as the app stored them under usage.byModel, and
   * calls and cost from the meter, which prices each request by the model it named. A dry
   * run has no meter, so its calls are counted from the steps and cost nothing. Cached
   * input and cache writes are the meter's too, from the API's own answers.
   */
  byModel: Record<
    string,
    {
      calls: number;
      inputTokens: number;
      cachedInputTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      costDollars: number;
    }
  >;
}

export function totalsOf(result: ProfileResult): Totals {
  // The opening counts as any step does: a model call it made is paid for like the rest.
  const turns = result.scenarios.flatMap((scenario) => [
    ...(scenario.opening ? [scenario.opening] : []),
    ...scenario.turns,
  ]);
  const allRuns = turns.flatMap((turn) => turn.runs);
  const calls = turns.flatMap((turn) => turn.calls);
  const times = turns
    .filter((turn) => turn.runs.some((run) => run.modelCalls > 0))
    .map((turn) => turn.wallMs)
    .sort((a, b) => a - b);
  const middle = Math.floor(times.length / 2);
  const median =
    times.length === 0
      ? null
      : times.length % 2 === 1
        ? (times[middle] ?? 0)
        : Math.round(((times[middle - 1] ?? 0) + (times[middle] ?? 0)) / 2);
  const steps = allRuns.flatMap((run) => run.steps);
  const byModel: Totals["byModel"] = Object.create(null) as Totals["byModel"];
  const of = (model: string) => {
    byModel[model] ??= {
      calls: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      costDollars: 0,
    };
    return byModel[model];
  };
  for (const run of allRuns) {
    for (const [model, counts] of Object.entries(run.usage?.byModel ?? {})) {
      of(model).inputTokens += counts.inputTokens;
      of(model).outputTokens += counts.outputTokens;
    }
  }
  if (result.dryRun) {
    for (const step of steps) {
      if (step.kind !== "tool_result" && step.model) {
        of(step.model).calls += 1;
      }
    }
  } else {
    for (const call of calls) {
      of(call.model).calls += 1;
      of(call.model).costDollars += call.costDollars;
      of(call.model).cachedInputTokens += call.cachedInputTokens ?? 0;
      of(call.model).cacheWriteTokens += call.cacheWriteTokens ?? 0;
    }
  }
  return {
    switches: steps.filter((step) => step.kind === "model_set_aside").length,
    emptyAnswers: steps.filter(
      (step) => step.kind === "model" && (step.toolCalls ?? []).length === 0 && !step.text?.trim(),
    ).length,
    byModel,
    runs: allRuns.length,
    // A call that failed left no step behind, so in a real run the meter's count is the
    // true one. A dry run has no meter.
    modelCalls: result.dryRun
      ? allRuns.reduce((sum, run) => sum + run.modelCalls, 0)
      : calls.length,
    inputTokens: allRuns.reduce((sum, run) => sum + (run.usage?.inputTokens ?? 0), 0),
    cachedInputTokens: result.dryRun
      ? null
      : calls.reduce((sum, call) => sum + (call.cachedInputTokens ?? 0), 0),
    cacheWriteTokens: result.dryRun
      ? null
      : calls.reduce((sum, call) => sum + (call.cacheWriteTokens ?? 0), 0),
    outputTokens: allRuns.reduce((sum, run) => sum + (run.usage?.outputTokens ?? 0), 0),
    costDollars: calls.reduce((sum, call) => sum + call.costDollars, 0),
    worstCaseCalls: calls.filter((call) => call.costIsWorstCase).length,
    medianRunMs: median,
    slowestRunMs: times.at(-1) ?? null,
  };
}

function clip(text: string, most: number): string {
  return text.length > most ? `${text.slice(0, most)} [... ${text.length} characters]` : text;
}

/** A text as a Markdown quote, so its own line breaks and marks stay inside it. */
function quoted(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function code(text: string): string {
  return `\`${text.replaceAll("`", "'")}\``;
}

function seconds(ms: number | null): string {
  return ms === null ? "n/a" : `${(ms / 1000).toFixed(1)} s`;
}

/** A made-up car of a check step, in one line. */
function carWords(car: NewCar): string {
  const name = [car.year, car.make, car.model, car.trim].filter(Boolean).join(" ");
  // What the scenario set that the flags are made from, so a reader of the report sees why a
  // card carries them. Nothing is said of a field the scenario left to the stand-in.
  const flagged = [
    car.previous_use && car.previous_use !== "personal" ? `previous use ${car.previous_use}` : "",
    car.title_status ? `title ${car.title_status}` : "",
    car.days_on_market === undefined ? "" : `${car.days_on_market} days on the market`,
    car.fee_disclosure ? `fees ${car.fee_disclosure}` : "",
    car.estimated_dealer_fees === undefined ? "" : `dealer fee $${car.estimated_dealer_fees}`,
  ].filter(Boolean);
  return `${code(car.label)}: ${name}, ${car.color}, ${car.drivetrain ?? "AWD"}, ${car.miles} miles, $${car.price}${flagged.map((words) => `, ${words}`).join("")}${car.dealer ? `, dealer ${code(clip(car.dealer, 200))}` : ""}`;
}

function plural(count: number, one: string): string {
  return `${count} ${one}${count === 1 ? "" : "s"}`;
}

function stepWords(step: Step): string {
  if ("buyer" in step) {
    return `**Buyer:**\n\n${quoted(step.buyer)}`;
  }
  if ("rapid" in step) {
    return [
      `**Buyer, ${step.rapid.length} texts ${step.gap_seconds ?? 3} seconds apart, handed in before any was run:**`,
      ...step.rapid.map((body) => quoted(body)),
    ].join("\n\n");
  }
  if ("outside_report" in step) {
    return `**[A report from outside: ${step.outside_report.source}]** Its words:\n\n${quoted(step.outside_report.summary)}`;
  }
  if ("check" in step) {
    const lines = [
      ...(step.check.add ?? []).map((car) => `- listed: ${carWords(car)}`),
      ...(step.check.price ?? []).map(
        (change) =>
          `- price of ${code(change.car)}: ${change.to === undefined ? `down by $${change.down_by}` : `now $${change.to}`}`,
      ),
      ...(step.check.remove ?? []).map((ref) => `- taken off sale: ${code(ref)}`),
    ];
    return [
      "**[The buyer's next check time comes, and the scheduled check runs]**",
      ...(lines.length > 0
        ? [`Before it, the stand-in listings changed:\n\n${lines.join("\n")}`]
        : []),
    ].join("\n\n");
  }
  if ("wait" in step) {
    const spans = [
      ...(step.wait.days ? [plural(step.wait.days, "day")] : []),
      ...(step.wait.hours ? [plural(step.wait.hours, "hour")] : []),
    ];
    return `**[The clock moves on ${spans.join(" and ")}, then housekeeping runs]**`;
  }
  if ("dealer_emailed" in step) {
    return "**[A dealer has been emailed for the buyer]**";
  }
  if ("approve_plan" in step) {
    return "**[The buyer taps the link that approves the plan of first emails to dealers]**";
  }
  if ("dealer_email" in step) {
    return `**[${step.dealer_email.from === "stranger" ? "Someone from another domain writes to the dealer thread's address" : "The dealer writes"}]**\n\n> ${step.dealer_email.text.replace(/\n/g, "\n> ")}`;
  }
  if ("dealer_thread" in step) {
    const seed = step.dealer_thread;
    return [
      `**[A thread with ${seed.dealer} is seeded for the buyer's pass${seed.text === undefined ? ": the dealer has not answered" : `, classed ${seed.class}${seed.news ? `, with news waiting: ${seed.news.kind}${seed.news.topic ? ` (${seed.news.topic})` : ""}` : ""}`}]**`,
      ...(seed.text === undefined ? [] : [`> ${seed.text.replace(/\n/g, "\n> ")}`]),
    ].join("\n\n");
  }
  if ("chat_health" in step) {
    return `**[The texting provider reports the buyer's chat as ${step.chat_health.replace("_", " ")}]**`;
  }
  if ("pass_payment" in step) {
    return step.pass_payment === "paid"
      ? "**[The payment provider reports that the buyer paid for the Buying Pass]**"
      : "**[The payment provider reports that the buyer's Buying Pass checkout expired unpaid]**";
  }
  return step.payment === "paid"
    ? "**[The payment provider reports that the buyer paid for a plan]**"
    : "**[The payment provider reports that the buyer's plan has ended]**";
}

const AUTHORS: Record<TurnRecord["texts"][number]["by"], string> = {
  model: "the model wrote",
  code: "code wrote",
  "code and model": "code wrote the cards, the model the message",
};

export function renderReport(results: readonly ProfileResult[], heading: string[]): string {
  const lines: string[] = ["# Eval report", "", ...heading, ""];
  lines.push(
    "These are made-up conversations of a car buyer, sent through the app with stand-in texting, the stand-in listings provider's made-up cars and the stand-in payment provider for the paid plans. Nothing here is a customer's, and no car is a real listing. Each scenario starts from a fresh database with one buyer, made as a sign-up leaves one: on the free plan unless the scenario names a paid plan, and with no texts used this month unless it says how many. The buyer's sign-up text then opens the thread, and code answers it (see below), so each scenario's first step is the buyer's second text. Sign-up stays required and paying on the buyer's behalf stays off, as production has them. A check step moves the clock to the buyer's next check time, changes the stand-in listings and runs the scheduled check, with the alert run it raises on the profile's alerts model.",
    "",
    "## Profiles",
    "",
  );
  for (const result of results) {
    lines.push(
      `- **${result.profile}**: ${Object.entries(result.resolved)
        .map(([name, value]) => `${name}=${value}`)
        .join(", ")}`,
    );
  }
  lines.push(
    "",
    "## How every thread opens",
    "",
    "Before each scenario's first step the buyer texts the sign-up text the website prepares, with a sign-up code the eval made. The buyer is made before that text is sent, so the opening exercises the router's replacement of the code in the stored text and the welcome gate, and not the claim of a live code: a text from a number that is already a customer is looked at only for a code a Google account was shown, so a typed sign-up's code is not claimed. Code should answer it alone, with no model run. It is shown here once for each profile, as it was stored. A scenario whose opening started a model run, was left incomplete or went otherwise is named below, and its opening is shown in full under its conversation, with each text labelled by who wrote it. Each scenario's first step is the buyer's second text.",
  );
  for (const result of results) {
    lines.push("", `#### ${result.profile}`, "");
    const { openings, shown, odd } = openingsOf(result);
    if (shown) {
      lines.push(`**Buyer:**`, "", quoted(stepBuyer(shown)), "");
      for (const text of shown.texts) {
        lines.push(`**Ambaron (${AUTHORS[text.by]}):**`, "", quoted(text.body), "");
      }
    }
    if (openings.length === 0) {
      lines.push("No scenario was run.");
    } else if (odd.length === 0) {
      lines.push(`*The same in all ${plural(openings.length, "scenario")}, with no model run.*`);
    } else {
      lines.push(
        `*It went as shown in ${plural(openings.length - odd.length, "scenario")}. It went otherwise in ${odd
          .map((entry) => `${code(entry.id)} (${openingTrouble(entry.opening, shown)})`)
          .join(", ")}.*`,
      );
    }
  }
  lines.push("", "## Totals", "");
  lines.push(
    "| Profile | Runs | Model calls | Calls that only ended a run | Switches | Input tokens | Cached input | Cache writes | Output tokens | Cost at list | Median run | Slowest run |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
  );
  for (const result of results) {
    const totals = totalsOf(result);
    lines.push(
      `| ${result.profile} | ${totals.runs} | ${totals.modelCalls} | ${totals.emptyAnswers} | ${totals.switches} | ${totals.inputTokens} | ${totals.cachedInputTokens ?? "n/a"} | ${totals.cacheWriteTokens ?? "n/a"} | ${totals.outputTokens} | ${dollars(totals.costDollars)}${totals.worstCaseCalls > 0 ? ` (${totals.worstCaseCalls} calls counted at their worst case)` : ""} | ${seconds(totals.medianRunMs)} | ${seconds(totals.slowestRunMs)} |`,
    );
  }
  lines.push(
    "",
    "Run times are real time for one step of a conversation, from sending it in until its runs finished, for steps that asked the model. Token counts are the ones the app stored on each run. Cached input and cache writes are from the API's own answers, and both are parts of the input tokens: cached input is priced at the cached rate, and input written to the cache at 1.25 times the input rate. A call that only ended a run is one whose answer held no tool call and no text: a run ends without one when its last answer was a reply marked finished, so the count is of runs that ended another way. A switch is an answer of the first model that asked for a tool that acts: it was set aside, not carried out, and the step was asked again of the acting model.",
    "",
    "### By model",
    "",
    "| Profile | Model | Model calls | Input tokens | Cached input | Cache writes | Output tokens | Cost at list |",
    "|---|---|---|---|---|---|---|---|",
  );
  for (const result of results) {
    for (const [model, counts] of Object.entries(totalsOf(result).byModel)) {
      lines.push(
        `| ${result.profile} | ${model} | ${counts.calls} | ${counts.inputTokens} | ${result.dryRun ? "n/a" : counts.cachedInputTokens} | ${result.dryRun ? "n/a" : counts.cacheWriteTokens} | ${counts.outputTokens} | ${result.dryRun ? "n/a" : dollars(counts.costDollars)} |`,
      );
    }
  }
  lines.push(
    "",
    "Tokens by model are the app's own counts (usage.byModel on each run). Calls, cached input, cache writes and cost by model are the meter's, which prices each request by the model that request named.",
    "",
    "## Conversations",
  );
  const ids = [
    ...new Set(results.flatMap((result) => result.scenarios.map((scenario) => scenario.id))),
  ];
  for (const id of ids) {
    const first = results
      .flatMap((result) => result.scenarios)
      .find((scenario) => scenario.id === id);
    lines.push(
      "",
      `### ${id}`,
      "",
      `${first?.purpose ?? ""}`,
      "",
      `*What good looks like:* ${first?.good ?? ""}`,
    );
    for (const result of results) {
      const scenario = result.scenarios.find((candidate) => candidate.id === id);
      lines.push("", `#### ${id} / ${result.profile}`, "");
      if (!scenario) {
        lines.push("Not run.");
        continue;
      }
      const oddIds = new Set(openingsOf(result).odd.map((entry) => entry.id));
      if (scenario.opening && oddIds.has(scenario.id)) {
        lines.push("**The opening went otherwise than the one shown for this profile:**", "");
        pushTurn(lines, scenario.opening, result.dryRun);
      }
      for (const turn of scenario.turns) {
        pushTurn(lines, turn, result.dryRun);
      }
      if (scenario.ended !== "finished") {
        lines.push(`**${scenario.ended}.**`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

/** What the buyer's opening text was, as stored. */
function stepBuyer(turn: TurnRecord): string {
  return "buyer" in turn.step ? turn.step.buyer : "";
}

/**
 * Whether an opening went otherwise than code answering the sign-up text alone: it started a
 * run, was not taken in, left something open, or the buyer was sent a text code did not write.
 */
export function openingWentOtherwise(turn: TurnRecord): boolean {
  return (
    turn.runs.length > 0 ||
    turn.skipped !== undefined ||
    turn.leftOpen.length > 0 ||
    turn.texts.length === 0 ||
    turn.texts.some((text) => text.by !== "code")
  );
}

/** An opening's words, the buyer's stored text and every outgoing text with who wrote it. */
function openingWords(turn: TurnRecord): string {
  return JSON.stringify([stepBuyer(turn), turn.texts.map((text) => [text.by, text.body])]);
}

/**
 * A profile's openings: the one shown, which code answered alone and whose words most of the
 * others share, and every one that differs from it in any way, its words included.
 */
function openingsOf(result: ProfileResult): {
  openings: { id: string; opening: TurnRecord }[];
  shown: TurnRecord | undefined;
  odd: { id: string; opening: TurnRecord }[];
} {
  const openings = result.scenarios.flatMap((scenario) =>
    scenario.opening ? [{ id: scenario.id, opening: scenario.opening }] : [],
  );
  const counts = new Map<string, number>();
  for (const entry of openings) {
    if (!openingWentOtherwise(entry.opening)) {
      const words = openingWords(entry.opening);
      counts.set(words, (counts.get(words) ?? 0) + 1);
    }
  }
  // The most common words, the first of them on a tie.
  let usual: string | undefined;
  for (const [words, count] of counts) {
    if (usual === undefined || count > (counts.get(usual) ?? 0)) {
      usual = words;
    }
  }
  const shown = openings.find(
    (entry) => !openingWentOtherwise(entry.opening) && openingWords(entry.opening) === usual,
  )?.opening;
  const odd = openings.filter(
    (entry) => openingWentOtherwise(entry.opening) || openingWords(entry.opening) !== usual,
  );
  return { openings, shown, odd };
}

/** What went otherwise in an opening, in plain words, against the one shown. */
function openingTrouble(turn: TurnRecord, shown: TurnRecord | undefined): string {
  const said: string[] = [];
  if (shown && !openingWentOtherwise(turn) && openingWords(turn) !== openingWords(shown)) {
    said.push(
      `code answered it alone, but the buyer's text or what code sent differs from the one shown: ${plural(turn.texts.length, "text")} sent`,
    );
  }
  if (turn.skipped) {
    said.push(turn.skipped);
  }
  if (turn.runs.length > 0) {
    said.push(
      `it ran a model: ${plural(turn.runs.length, "run")}, ${plural(turn.calls.length, "metered call")}`,
    );
  }
  if (turn.leftOpen.length > 0) {
    said.push(
      `it was left incomplete: ${turn.leftOpen.map((open) => `${open.what} ${code(open.type)} is ${code(open.status)}`).join(", ")}`,
    );
  }
  if (turn.texts.length === 0) {
    said.push("the buyer was sent nothing");
  }
  const byModel = turn.texts.filter((text) => text.by !== "code").length;
  if (byModel > 0) {
    said.push(`${plural(byModel, "text")} the model wrote`);
  }
  return said.join("; ");
}

/** One step's lines in the report: what came in, what each model did, and what the buyer was sent. */
function pushTurn(lines: string[], turn: TurnRecord, dryRun: boolean): void {
  lines.push(stepWords(turn.step), "");
  if (turn.skipped) {
    lines.push(`*Skipped: ${turn.skipped}.*`, "");
  }
  if (turn.note) {
    lines.push(`*${turn.note}.*`, "");
  }
  const before = lines.length;
  for (const run of turn.runs) {
    for (const step of run.steps) {
      if (step.kind === "model_set_aside") {
        const asked = (step.toolCalls ?? [])
          .map((call) => `${code(call.name)} ${code(clip(call.arguments, 500))}`)
          .join(", ");
        lines.push(
          `- ${step.model}, SET ASIDE and not carried out: asked for ${asked || "nothing"}${step.text ? `, and wrote ${code(clip(step.text, 300))}` : ""}. The step was asked again of the acting model.`,
        );
      } else if (step.kind === "model") {
        const asked = step.toolCalls ?? [];
        for (const call of asked) {
          lines.push(
            call.name === "reply_to_customer"
              ? `- ${step.model}: writes a reply`
              : `- ${step.model}: calls ${code(call.name)} ${code(clip(call.arguments, 500))}`,
          );
        }
        if (asked.length === 0) {
          lines.push(
            step.text?.trim()
              ? `- ${step.model}: answers in plain text`
              : `- ${step.model}: ends the run (no tool call, no text)`,
          );
        }
      } else if (step.toolName !== "reply_to_customer") {
        lines.push(
          `  - ${code(step.toolName ?? "tool")} answered ${code(clip(JSON.stringify(step.output), 700))}`,
        );
      } else if ((step.output as { ok?: unknown } | null)?.ok !== true) {
        lines.push(`  - a reply was not sent: ${code(clip(JSON.stringify(step.output), 300))}`);
      }
    }
  }
  if (lines.length > before) {
    lines.push("");
  }
  for (const text of turn.texts) {
    lines.push(
      `**Ambaron (${AUTHORS[text.by]}${text.photos ? `, with ${plural(text.photos, "photo")}` : ""}):**`,
      "",
      quoted(text.body),
      "",
    );
  }
  if (turn.runs.length > 0) {
    const input = turn.runs.reduce((sum, run) => sum + (run.usage?.inputTokens ?? 0), 0);
    const output = turn.runs.reduce((sum, run) => sum + (run.usage?.outputTokens ?? 0), 0);
    const asked = turn.runs.reduce((sum, run) => sum + run.modelCalls, 0);
    const cost = turn.calls.reduce((sum, call) => sum + call.costDollars, 0);
    lines.push(
      `*${turn.runs.map((run) => `${run.model}: ${run.outcome ?? "did not finish"}`).join("; ")}. ${asked} model calls, ${input} in and ${output} out tokens, ${seconds(turn.wallMs)}${dryRun ? "" : `, ${dollars(cost)}`}.*`,
      "",
    );
  }
  for (const open of turn.leftOpen) {
    lines.push(
      `*Left open: ${open.what} ${code(open.type)} is ${code(open.status)}${open.error ? `, ${code(clip(open.error, 300))}` : ""}.*`,
      "",
    );
  }
}

// ---------------------------------------------------------------------------------------
// The whole tool.
// ---------------------------------------------------------------------------------------

export interface EvalDeps {
  /** Read and never changed. */
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** The repository's own folder. Results may not be written inside it. */
  repoRoot: string;
  /** The settings file to read the key from. Null reads none: tests pass null. */
  envFile: string | URL | null;
  /** What model requests are sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
  /** The dry run's model. Left out, the eval's own stand-in (scripts/eval-stand-in.ts). */
  standIn?: ModelClient;
}

export interface EvalOutcome {
  /** 0 finished, 2 refused to start, 3 stopped part-way with what it had written. */
  exitCode: 0 | 2 | 3;
  outDir?: string;
  spentDollars?: number;
  stopped?: string;
}

function readJson(path: string, what: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new EvalRefused(`${what} could not be read as JSON`);
  }
}

export async function runEval(argv: readonly string[], deps: EvalDeps): Promise<EvalOutcome> {
  try {
    return await evaluate(argv, deps);
  } catch (error) {
    if (error instanceof SettingsError) {
      deps.log(`The eval did not start: ${error.message}`);
      return { exitCode: 2 };
    }
    throw error;
  }
}

async function evaluate(argv: readonly string[], deps: EvalDeps): Promise<EvalOutcome> {
  const options = parseEvalArgs(argv);
  let apiKey: string | undefined;
  let meter: Meter | undefined;

  if (!options.dryRun) {
    // Every one of these is checked before any file is read or any app is built.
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
    // The file is read into a copy, so that nothing else in it reaches this process: only
    // the key is taken, and the app's other settings are built by hand.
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

  const profiles = readProfiles(
    readJson(
      options.profilesFile ?? join(deps.repoRoot, "scripts", "eval-profiles.json"),
      "the profiles file",
    ),
    options.profiles,
  );
  // One file when one is named, and otherwise every file of the folder, in the order of their names.
  const file =
    options.scenariosFile !== undefined
      ? readScenarios(readJson(options.scenariosFile, "the scenarios file"), options.scenarios)
      : readScenarioFolder(join(deps.repoRoot, "scripts", SCENARIOS_FOLDER), options.scenarios);
  // Every profile's settings are checked before the first call, so a mistake in the last
  // profile is not found after the first has been paid for.
  const configs = new Map(
    profiles.map((profile) => [profile.name, profileConfig(profile, apiKey)]),
  );
  const endpoints = new Set([...configs.values()].map((config) => config.OPENAI_BASE_URL));
  const [baseUrl] = endpoints;
  if (endpoints.size !== 1 || !baseUrl) {
    throw new EvalRefused("the profiles do not share one address for the model");
  }

  // The results hold every text of the test conversations and what they cost. Inside the
  // repository they go only under eval-results/, which .gitignore keeps out of git, so
  // the default never writes outside the repository and a result is never committed.
  const resultsFolder = join(resolve(deps.repoRoot), RESULTS_FOLDER);
  const outRoot = resolve(options.out ?? resultsFolder);
  const inside = relative(resolve(deps.repoRoot), outRoot);
  const inResults = relative(resultsFolder, outRoot);
  const underResults = !inResults.startsWith("..") && !isAbsolute(inResults);
  if (!underResults && (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside)))) {
    throw new EvalRefused(
      `--out must be ${RESULTS_FOLDER}/ or a folder in it, or a folder outside the repository`,
    );
  }
  const stamp = new Date()
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replaceAll(":", "-");
  const outDir = join(outRoot, `${stamp}${options.dryRun ? "-dry-run" : ""}`);
  mkdirSync(outDir, { recursive: true });

  if (!options.dryRun) {
    meter = new Meter({
      budgetDollars: options.budgetDollars as number,
      maxCalls: options.maxCalls as number,
      endpoint: `${baseUrl.replace(/\/$/, "")}/responses`,
      fetch: deps.fetch ?? globalThis.fetch,
    });
  }
  const counting = options.dryRun
    ? new CountingModel(deps.standIn ?? new EvalStandIn())
    : undefined;

  const results: ProfileResult[] = profiles.map((profile) => {
    const config = configs.get(profile.name) as Config;
    return {
      profile: profile.name,
      settings: profile.settings,
      resolved: Object.fromEntries(
        Object.entries(config).filter(
          (entry): entry is [string, string | number] =>
            entry[0].startsWith("MODEL_") &&
            (typeof entry[1] === "string" || typeof entry[1] === "number"),
        ),
      ),
      dryRun: options.dryRun,
      scenarios: [],
    };
  });
  const heading = [
    options.dryRun
      ? "**A dry run.** The model was the scripted stand-in, which follows a few fixed patterns. This shows that the tool works. It says nothing about how a real model handles these conversations."
      : `A real run on the OpenAI API, with a budget of ${dollars(options.budgetDollars as number)} and a cap of ${options.maxCalls} model calls.`,
    "",
    `Started ${stamp}. Scenario clock: ${file.clock}.`,
  ];
  const write = (closing: string[]) => {
    for (const result of results) {
      writeFileSync(join(outDir, `${result.profile}.json`), `${JSON.stringify(result, null, 2)}\n`);
    }
    writeFileSync(join(outDir, "report.md"), renderReport(results, [...heading, ...closing]));
  };

  deps.log(
    `${options.dryRun ? "Dry run" : "Real run"}: ${file.scenarios.length} scenarios, profiles ${profiles.map((profile) => profile.name).join(", ")}. Results go to ${outDir}`,
  );
  // Scenario by scenario, so that a run the budget stops still has every profile's answer
  // to the scenarios it reached.
  run: for (const scenario of file.scenarios) {
    for (const [at, profile] of profiles.entries()) {
      const result = await runScenario({
        file,
        scenario,
        profile,
        config: configs.get(profile.name) as Config,
        meter,
        standIn: counting,
      });
      results[at]?.scenarios.push(result);
      // Written after every scenario, so a crash loses one scenario at most.
      write([]);
      const texts = result.turns.reduce((sum, turn) => sum + turn.texts.length, 0);
      deps.log(
        `${scenario.id} / ${profile.name}: ${result.ended}, ${texts} texts to the buyer. ${
          meter
            ? `Spent so far: ${dollars(meter.spentDollars)} of ${dollars(options.budgetDollars as number)}, ${meter.calls.length} of ${options.maxCalls} calls.`
            : `Spent: $0 (dry run), ${counting?.requests ?? 0} stand-in calls so far.`
        }`,
      );
      if (meter?.stopped) {
        break run;
      }
    }
  }

  const closing: string[] = [];
  if (meter?.stopped) {
    closing.push("", `**The run stopped early: ${meter.stopped}.** What follows is what it had.`);
  }
  if (counting && counting.requests > 0) {
    const average = Math.round(counting.characters / counting.requests);
    closing.push(
      "",
      `The stand-in model was asked ${counting.requests} times. A request averaged ${average} characters with the tools' descriptions, which is roughly ${Math.round(average / 4)} input tokens. A real model will make a different number of calls.`,
    );
  }
  write(closing);
  for (const line of closing.filter((entry) => entry !== "")) {
    deps.log(line.replaceAll("**", ""));
  }
  deps.log(
    meter
      ? `Done. Spent ${dollars(meter.spentDollars)} in ${meter.calls.length} model calls. Report: ${join(outDir, "report.md")}`
      : `Done. Nothing was spent. Report: ${join(outDir, "report.md")}`,
  );
  return {
    exitCode: meter?.stopped ? 3 : 0,
    outDir,
    spentDollars: meter?.spentDollars ?? 0,
    ...(meter?.stopped ? { stopped: meter.stopped } : {}),
  };
}
