/**
 * A search for repair shops by OpenAI's Responses API with its web search tool, over plain HTTPS
 * (docs/shops.md, "The search").
 *
 * NOTHING IN THIS FILE HAS MET THE LIVE API. The request follows OpenAI's own pages as read on
 * 2026-12-08 (the research file of step 4, "web_search"): the web search guide (`tools` with
 * `{ type: "web_search" }`, an approximate `user_location` of country, city, region and timezone,
 * `search_context_size`, `include: ["web_search_call.action.sources"]` for every URL read, and the
 * rule that a result shown from web results carries a clickable source), the Responses reference
 * (`max_tool_calls`, `store`, `text.format` of type `json_schema` with `strict: true`) and the
 * pricing page ($10 for 1,000 web search calls, the pages read billed as input tokens at the
 * model's rate). The lead's own test of 2026-12-08 ran these instructions on `gpt-6.1-terra` with
 * this tool through a script of its own, not through this file. How the answer is read (status,
 * refusal, usage) is the free check's reader's (src/check/reader-openai.ts), which has not met the
 * live API either, and src/agent/models/openai.ts, which has.
 *
 * One request per search and no retry: a failure reports its cause in fixed words with a status
 * and a code (SHOP_SEARCH_FAILURES), and the customer may ask again. The answer goes only to code,
 * which checks every shop in it (src/shops/checks.ts) before anything is stored or shown.
 */

import { costMicros, READER_PRICES } from "../check/reader.js";
import { strictSchema } from "../check/reader-openai.js";
import { SHOP_SEARCH_INSTRUCTIONS, shopSearchMessage } from "./query.js";
import {
  ShopSearchAnswer,
  type ShopSearcher,
  type ShopSearchInput,
  type ShopSearchOutcome,
  type ShopSearchUsage,
} from "./types.js";

/** One web search call, in millionths of a dollar: $10 for 1,000 (OpenAI's pricing page). */
export const WEB_SEARCH_CALL_MICROS = 10_000;

/** The schema's name in the request, which OpenAI asks for beside it. */
export const SHOP_SCHEMA_NAME = "repair_shops";

/** The most tokens one answer may use, reasoning included. Five shops of JSON fit many times over. */
const MAX_OUTPUT_TOKENS = 12_000;

/**
 * The input a search is allowed for in the day's spend before its own cost is known: the pages
 * its web searches read come in as input. Rests on the lead's test of 8 December (six searches,
 * $0.22 in all, about $0.04 each), with room many times over; not a limit the request sets.
 */
const INPUT_TOKENS_ALLOWED = 100_000;

/**
 * What one search is counted at in the day's spend while its cost is not known (still asking, or
 * failed with none reported): every web search call the request allows, the most output it
 * allows, and INPUT_TOKENS_ALLOWED of input, at the model's price, or at the dearest price there
 * is for a model with none.
 */
export function searchCostCeilingMicros(model: string, maxToolCalls: number): number {
  const priced = Object.hasOwn(READER_PRICES, model)
    ? model
    : (Object.keys(READER_PRICES).sort(
        (a, b) => (READER_PRICES[b]?.output ?? 0) - (READER_PRICES[a]?.output ?? 0),
      )[0] ?? model);
  return (
    maxToolCalls * WEB_SEARCH_CALL_MICROS +
    costMicros(priced, {
      inputTokens: INPUT_TOKENS_ALLOWED,
      cachedInputTokens: 0,
      outputTokens: MAX_OUTPUT_TOKENS,
    })
  );
}

/** Built once: the schema is the same for every search. */
export const SHOP_ANSWER_JSON_SCHEMA = strictSchema(ShopSearchAnswer);

export interface OpenAIShopSearcherOptions {
  apiKey: string;
  /** SHOPS_MODEL. Refused unless READER_PRICES has its price, so no search goes uncounted. */
  model: string;
  /** Low, as the test ran. */
  effort?: "low" | "medium" | "high";
  /** SHOPS_MAX_TOOL_CALLS: the most web searches one answer may make. */
  maxToolCalls: number;
  /** SHOPS_SEARCH_TIMEOUT_MS: the deadline for the whole request, its answer included. */
  timeoutMs: number;
  /** Defaults to https://api.openai.com/v1 */
  baseUrl?: string;
  /** Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

export class OpenAIShopSearcher implements ShopSearcher {
  readonly name = "openai";
  private readonly baseUrl: string;

  constructor(private readonly options: OpenAIShopSearcherOptions) {
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    if (!Object.hasOwn(READER_PRICES, options.model)) {
      throw new Error("the shop search's model has no price, so its searches could not be counted");
    }
  }

  async search(
    input: ShopSearchInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<ShopSearchOutcome> {
    const send = this.options.fetch ?? globalThis.fetch;
    const ours = AbortSignal.timeout(this.options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([ours, options.signal]) : ours;
    let response: Response;
    try {
      response = await send(`${this.baseUrl}/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(this.body(input)),
        // A redirect would send the key again to wherever it points.
        redirect: "error",
        signal,
      });
    } catch {
      // A transport error, a redirect or the deadline. The runtime's words can repeat the key.
      return { ok: false, failure: ours.aborted ? "timeout" : "unknown" };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, failure: "http", httpStatus: response.status };
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return { ok: false, failure: ours.aborted ? "timeout" : "unknown" };
    }
    return this.outcome(data);
  }

  /** The request's body. Public so tests can read it. */
  body(input: ShopSearchInput): Record<string, unknown> {
    const location: Record<string, string> = { type: "approximate", country: "US" };
    if (input.city) {
      location.city = input.city;
    }
    if (input.state) {
      location.region = input.state;
    }
    if (input.timeZone) {
      location.timezone = input.timeZone;
    }
    return {
      model: this.options.model,
      input: [
        { role: "developer", content: SHOP_SEARCH_INSTRUCTIONS },
        { role: "user", content: shopSearchMessage(input) },
      ],
      tools: [{ type: "web_search", user_location: location }],
      max_tool_calls: this.options.maxToolCalls,
      include: ["web_search_call.action.sources"],
      text: {
        format: {
          type: "json_schema",
          name: SHOP_SCHEMA_NAME,
          strict: true,
          schema: SHOP_ANSWER_JSON_SCHEMA,
        },
      },
      // The provider keeps no response object; our own store keeps what a search needs.
      store: false,
      max_output_tokens: MAX_OUTPUT_TOKENS,
      reasoning: { effort: this.options.effort ?? "low" },
    };
  }

  private outcome(data: unknown): ShopSearchOutcome {
    if (!isRecord(data)) {
      return { ok: false, failure: "unknown" };
    }
    const usage = this.usage(data);
    if (data.status === "incomplete" || isRecord(data.incomplete_details)) {
      return { ok: false, failure: "incomplete", usage };
    }
    if (data.status !== "completed" || (data.error !== undefined && data.error !== null)) {
      return { ok: false, failure: "unknown", usage };
    }
    if (!Array.isArray(data.output)) {
      return { ok: false, failure: "invalid_answer", usage };
    }
    const texts: string[] = [];
    for (const item of data.output as unknown[]) {
      if (!isRecord(item) || item.type !== "message") {
        continue;
      }
      if (!Array.isArray(item.content)) {
        return { ok: false, failure: "invalid_answer", usage };
      }
      for (const part of item.content as unknown[]) {
        if (isRecord(part) && part.type === "refusal") {
          return { ok: false, failure: "refused", usage };
        }
        if (isRecord(part) && part.type === "output_text" && typeof part.text === "string") {
          texts.push(part.text);
        }
      }
    }
    if (texts.length !== 1) {
      return { ok: false, failure: "invalid_answer", usage };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(texts[0] as string);
    } catch {
      return { ok: false, failure: "invalid_answer", usage };
    }
    const answer = ShopSearchAnswer.safeParse(parsed);
    if (!answer.success) {
      return { ok: false, failure: "invalid_answer", usage };
    }
    return { ok: true, answer: answer.data, usage };
  }

  /** The answer's counts and their cost, or null when they cannot be read as counts. */
  private usage(data: Record<string, unknown>): ShopSearchUsage | null {
    const value = data.usage;
    if (!isRecord(value)) {
      return null;
    }
    const inputTokens = value.input_tokens;
    const outputTokens = value.output_tokens;
    const details = value.input_tokens_details;
    const cached =
      isRecord(details) && details.cached_tokens !== undefined ? details.cached_tokens : 0;
    if (
      !isCount(inputTokens) ||
      !isCount(outputTokens) ||
      !isCount(cached) ||
      cached > inputTokens
    ) {
      return null;
    }
    const searches = Array.isArray(data.output)
      ? (data.output as unknown[]).filter(
          (item) => isRecord(item) && item.type === "web_search_call",
        ).length
      : 0;
    const counts = { inputTokens, cachedInputTokens: cached, outputTokens };
    return {
      searches,
      ...counts,
      costMicros: costMicros(this.options.model, counts) + searches * WEB_SEARCH_CALL_MICROS,
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A token count: a whole number from 0 to a billion. */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1e9;
}
