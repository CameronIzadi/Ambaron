import { declareForStrictMode } from "../arguments.js";
import {
  type ModelClient,
  type ModelFailureCause,
  type ModelMessage,
  type ModelRequest,
  ModelRequestFailed,
  type ModelResponse,
  type ToolCall,
} from "../model.js";

export interface OpenAIModelOptions {
  apiKey: string;
  /** Defaults to https://api.openai.com/v1 */
  baseUrl?: string;
  timeoutMs?: number;
  /**
   * The most tokens one response may produce. OpenAI counts reasoning tokens against it as
   * well as what the model writes. Left out, the API's own limit applies.
   */
  maxOutputTokens?: number;
  /** What requests are sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
  /** The time a Retry-After given as a date is read against, in milliseconds. For tests. */
  now?: () => number;
}

type InputItem =
  | { role: "user" | "assistant" | "developer"; content: string }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string };

/** The statuses OpenAI documents for a response. Only these are repeated in an error. */
const KNOWN_STATUSES = ["completed", "failed", "in_progress", "cancelled", "queued", "incomplete"];

/**
 * OpenAI's Responses API, called over plain HTTPS.
 *
 * Run against the live API on three days.
 *
 * On 2026-11-28, through this code on one machine: `gpt-6.1-terra` at efforts `low` and
 * `medium` and `gpt-6.2-sol` at `medium`, most of the calls through `npm run eval` (476, 48,
 * 48, 22, 8 and 11 calls in six runs), eight in a live conversation and one alert run. The
 * declaration of optional arguments described below met the live API: the models sent null
 * for every optional argument. So did the layout of a request since 2026-11-16: about 10,000
 * of the 12,000 to 16,000 input tokens of a buyer's run were read from the prompt cache. No
 * answer asked for a tool that acts, so no step moved to `MODEL_ACT`. Once, `gpt-6.2-sol`
 * answered in plain text with the reply tool's arguments as JSON and stray words after them,
 * which is why the runner has `readsAsStrayCall` (src/agent/runner.ts).
 *
 * On 2026-11-15, before optional arguments were declared as they are now: 238 calls
 * through `npm run eval` on another branch, which sends 27 made-up conversations through the runner with stand-in
 * texting, voice, booking and place search. Half the calls had `gpt-6.1-sol` at effort
 * `medium` as the main model and half `gpt-6.1-terra` at `medium`, each with
 * `gpt-6.1-terra` at `low` for routine runs, `max_output_tokens` 8000 and `store: false`.
 * The report of that run shows no call that failed. That covered runs of several turns, with tool
 * calls and their outputs handed back up to four times, two tool calls in one response,
 * and the token counts. It also showed what the model sends for an optional argument:
 * tools were then declared with their schemas as zod writes them, optional properties left
 * out of `required`, and every optional id came back as the all-zeros id. See
 * `src/agent/arguments.ts`.
 *
 * The declaration that this file sends since then (every argument required, an optional
 * one allowed to be null) follows OpenAI's function-calling guide as read on 2026-11-15.
 * The project lead reports one conversation on the live API with it, later that day: the
 * model sent null for the three optional ids of `find_open_times`, and a haircut was
 * booked. Nothing wider than that one conversation was run with it before 2026-11-28.
 *
 * On 2026-11-14, as the file stood at commit b76da22: five calls,
 * `gpt-6.1-terra` at effort `low` and `gpt-6.1-sol` at effort `medium`, each with
 * `max_output_tokens` 2000, `store: false` and the app's real tool list for a customer's
 * run. All came back HTTP 200 with status `completed`. The API accepted the tool schemas,
 * `reasoning.effort` and `max_output_tokens` as sent. Each model answered with one
 * `function_call`, which was read correctly. A second turn that handed the call and its
 * output back was accepted, and Sol then answered with a message whose only part was an
 * empty `output_text`, which is read as no text and no tool calls.
 *
 * NOT run against the live API on 2026-11-28: a response cut off by `MODEL_MAX_OUTPUT_TOKENS`
 * (`incomplete`), and any error answer from the API.
 *
 * NOT run against the live API on 2026-11-14 or 2026-11-15: a cut-off response (`incomplete`), a failed status, a
 * timeout, the checks added after that commit (only a `completed` response is acted on;
 * transport and parser errors get fixed wording; the whole response is refused when a
 * function call is not finished, has a name or id that is not shaped like one, repeats
 * another call's id or has arguments that are not a string, when a message is not finished,
 * is not the assistant's or has text that is not a string, when an item is not an object
 * with a type, or when a token count is not a whole number from 0 to 1,000,000,000), the
 * app's own server, and any other effort. Items of other types are not checked.
 *
 * THE LAYOUT OF A REQUEST SINCE 2026-11-16 MET THE LIVE API ON 2026-11-28 (above). `instructions` now
 * holds only the rules, the same for every customer. The time and what is known about the buyer
 * go as one input message of role `developer`, a plain string, placed after the
 * conversation and before the run's own tool calls. The counts of cached and
 * cache-written input are read from `usage.input_tokens_details` (`cached_tokens`,
 * `cache_write_tokens`), and are left out, never refused, when they cannot be read. All of this follows OpenAI's prompt-caching guide and Responses
 * reference as the project lead read them through a fetch tool that day: caching is on by
 * default for these models, one breakpoint is placed at the end of the latest user
 * message or tool result, and a developer message later in the input is not one. No
 * `prompt_cache_key` and no other caching parameter is sent, on purpose: a key for each
 * customer would stop customers sharing the cached tools and rules. Before 2026-11-28 it was
 * not known whether the API accepts a developer message in that place, whether the model
 * reads it as intended, and how much of a run's first request is in fact read from the
 * cache. The runs of that day answered the first and the last (about 10,000 of 12,000 to
 * 16,000 input tokens of a buyer's run from the cache). The second, whether the model reads
 * the note as intended, is not settled here.
 *
 * The effort and output cap parameters (`reasoning.effort`, `max_output_tokens`) and the
 * `incomplete` status follow OpenAI's reference as read on 2026-11-14.
 *
 * WHY A REQUEST FAILED (`ModelRequestFailed`, src/agent/model.ts) follows OpenAI's own guides as
 * read on 2026-12-01 (developers.openai.com/api/docs/guides/error-codes and .../rate-limits), and
 * NO ERROR ANSWER OF ANY KIND HAS MET THE LIVE API: every status, body and header below is the
 * guides' word, met only by this file's tests. What the guides say: 401 is a wrong, revoked or
 * unauthorised key, an organisation the account is not in, or an address outside the project's
 * allowlist, and 403 a country, region or territory not supported: both `key_refused`. A 429 is
 * a rate limit ("Rate limit reached for requests", or "Slow down", `error.code` `slow_down`), or
 * credits, quota or a spend limit used up, told apart by `error.code`
 * (`credit_balance_exhausted`, `organization_spend_limit_exceeded`,
 * `project_spend_limit_exceeded`, `organization_usage_limit_exceeded`; "For billing-related
 * errors, inspect `error.code`"), where "the broader `error.type` can still be
 * `insufficient_quota`" and the rate-limits guide's samples test `error.code` for
 * `insufficient_quota`: any of those is `quota_spent`, any other 429 `rate_limited`. 500 is "Issue
 * on our servers" and 503 "Model temporarily overloaded": `provider_down`. The error-codes guide
 * has no entry for 404; it is read as `model_unknown`, a model's name the provider does not have,
 * which is our own guess and not the guide's. Retry-After is "the minimum number of seconds to
 * wait" and "may be present on 429 responses caused by a temporary rate limit" and on a 503; the
 * guide gives no HTTP date form, but its samples read one, so both are read. Retrying a quota
 * error "won't restore API access".
 */
export class OpenAIModel implements ModelClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: OpenAIModelOptions) {
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  async respond(request: ModelRequest): Promise<ModelResponse> {
    // Looked up at call time, so a test that replaces the global one is honoured.
    const send = this.options.fetch ?? globalThis.fetch;
    const ours = AbortSignal.timeout(this.timeoutMs);
    // The runtime's own error can repeat the key (a header it would not accept) and the
    // provider's can repeat anything. This error is stored and logged, so its wording is
    // fixed and the original is not kept as a cause.
    const response = await this.post(send, ours, request);
    if (!response) {
      throw ours.aborted
        ? new ModelRequestFailed(
            "the model request could not be completed (timed out)",
            "timed_out",
          )
        : new ModelRequestFailed("the model request could not be completed", "not_completed");
    }
    if (!response.ok) {
      throw await this.refusal(response, ours);
    }
    return this.read(response);
  }

  /**
   * Why the provider answered with an error status, and its Retry-After when it gave one on a 429
   * or a 503 (OpenAI's error-codes and rate-limits guides, read 2026-12-01). The message is the
   * same fixed sentence for every status. Only a 429's body is read, at most QUOTA_BODY_MAX_BYTES
   * of it and inside the request's own time limit (`signal`), and only its error's code and type
   * are looked at, each compared whole with QUOTA_SPENT: nothing of the body is repeated, stored or
   * logged.
   */
  private async refusal(response: Response, signal: AbortSignal): Promise<ModelRequestFailed> {
    const message = `the model request failed with status ${response.status}`;
    const status = response.status;
    const waitFor =
      status === 429 || status === 503
        ? readRetryAfter(response.headers.get("retry-after"), (this.options.now ?? Date.now)())
        : undefined;
    let failure: ModelFailureCause;
    if (status === 401 || status === 403) {
      failure = "key_refused";
    } else if (status === 404) {
      failure = "model_unknown";
    } else if (status === 429) {
      failure = (await quotaSpent(response, signal)) ? "quota_spent" : "rate_limited";
    } else if (status >= 500) {
      failure = "provider_down";
    } else {
      failure = "other";
    }
    return new ModelRequestFailed(message, failure, waitFor);
  }

  /** The request. Undefined when it could not be completed, whatever the reason. */
  private async post(
    send: typeof fetch,
    signal: AbortSignal,
    request: ModelRequest,
  ): Promise<Response | undefined> {
    try {
      return await this.send(send, signal, request);
    } catch {
      return undefined;
    }
  }

  private send(send: typeof fetch, signal: AbortSignal, request: ModelRequest): Promise<Response> {
    return send(`${this.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: request.model,
        instructions: request.system,
        input: request.messages.flatMap(toInputItems),
        tools: request.tools.map((tool) => ({
          type: "function",
          name: tool.name,
          description: tool.description,
          // Every argument required, an optional one allowed to be null: the form the
          // API's strict mode asks for. `strict` itself is left out, as it was for every
          // call that has met the live API: the API then uses strict mode when the schema
          // allows it and its best effort otherwise, and this form reads the same in both.
          parameters: declareForStrictMode(tool.parameters),
        })),
        // Conversations are kept in our own database, word for word. Nothing is stored upstream.
        store: false,
        // Each is sent only when set, so that leaving one out means the API's default.
        // No temperature is sent: the models reject it while reasoning is on.
        ...(request.effort ? { reasoning: { effort: request.effort } } : {}),
        ...(this.options.maxOutputTokens !== undefined
          ? { max_output_tokens: this.options.maxOutputTokens }
          : {}),
      }),
      signal,
    });
  }

  private async read(response: Response): Promise<ModelResponse> {
    // A parser's error quotes the text it could not read, so it is not passed on either.
    const parsed: unknown = await response.json().catch(() => undefined);
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("the model's answer was not JSON");
    }
    const data = parsed as {
      status?: unknown;
      error?: unknown;
      incomplete_details?: { reason?: unknown } | null;
      output?: unknown;
      usage?: unknown;
    };
    if (data.status === "incomplete") {
      // A response that was cut off comes back with HTTP 200. It can hold half a tool call,
      // so none of it is used: the run fails and the event is tried again.
      const reason = data.incomplete_details?.reason;
      if (reason === "max_output_tokens") {
        throw new Error(
          "the model's response was cut off (max_output_tokens). Raise MODEL_MAX_OUTPUT_TOKENS if this keeps happening",
        );
      }
      // Only a reason from OpenAI's documented list is repeated. Anything else is their text.
      const known =
        reason === "content_filter" || reason === "max_messages" || reason === "steered";
      throw new Error(
        `the model's response was incomplete (${known ? reason : "no known reason"})`,
      );
    }
    // Only a completed response is acted on. A failed one comes back with HTTP 200 too, and
    // can still carry a tool call. Nothing from the response is repeated in these errors.
    if (data.status !== "completed") {
      const status = KNOWN_STATUSES.find((known) => known === data.status);
      throw new Error(
        `the model's response was not a completed one (status: ${status ?? "missing or not a known one"})`,
      );
    }
    if (data.error !== undefined && data.error !== null) {
      throw new Error("the model's response carried an error");
    }
    if (!Array.isArray(data.output)) {
      throw new Error("the model's response had no list of output");
    }

    // Every item is checked before anything is handed back, so one bad item means no tool
    // call from this response runs. An item of a kind not read here (reasoning, and
    // whatever comes later) is skipped untouched.
    const toolCalls: ToolCall[] = [];
    const texts: string[] = [];
    const seen = new Set<string>();
    for (const item of data.output as unknown[]) {
      if (!isRecord(item) || typeof item.type !== "string") {
        throw new Error(MALFORMED_ITEM);
      }
      if (item.type === "function_call") {
        // The whole response can be completed while one call in it is marked unfinished.
        const finished = item.status === undefined || item.status === "completed";
        // The name and the id are stored on the run and handed back to the API, so each
        // must look like one. A name the database cannot hold would otherwise come back
        // inside the database's own error.
        if (
          !finished ||
          typeof item.call_id !== "string" ||
          !CALL_ID.test(item.call_id) ||
          typeof item.name !== "string" ||
          !TOOL_NAME.test(item.name) ||
          typeof item.arguments !== "string"
        ) {
          throw new Error(MALFORMED_ITEM);
        }
        // Two calls under one id could not be told apart when their outputs go back.
        if (seen.has(item.call_id)) {
          throw new Error(MALFORMED_ITEM);
        }
        seen.add(item.call_id);
        toolCalls.push({ id: item.call_id, name: item.name, arguments: item.arguments });
      } else if (item.type === "message") {
        const finished = item.status === undefined || item.status === "completed";
        // A message that is not the assistant's is not the model's answer.
        const ours = item.role === undefined || item.role === "assistant";
        if (!finished || !ours || (item.content !== undefined && !Array.isArray(item.content))) {
          throw new Error(MALFORMED_ITEM);
        }
        for (const part of (item.content ?? []) as unknown[]) {
          if (!isRecord(part)) {
            throw new Error(MALFORMED_ITEM);
          }
          if (part.type === "output_text") {
            if (typeof part.text !== "string") {
              throw new Error(MALFORMED_ITEM);
            }
            // The live API closes a run with an empty text. That is nothing said.
            if (part.text) {
              texts.push(part.text);
            }
          }
        }
      }
    }
    const usage = readUsage(data.usage);
    return {
      text: texts.length > 0 ? texts.join("\n") : undefined,
      toolCalls,
      usage,
    };
  }
}

const MALFORMED_ITEM = "the model's response had an output item that was unfinished or malformed";

/**
 * The values of a 429's `error.code` that mean the account's credits, quota or spend limit is used
 * up, as OpenAI's error-codes guide lists them on 2026-12-01 (and `insufficient_quota`, which its
 * rate-limits guide's code samples test `error.code` for and its error-codes guide names as the
 * `error.type` such an error can still carry). Retrying any of them "won't restore API access".
 */
const QUOTA_SPENT: ReadonlySet<string> = new Set([
  "insufficient_quota",
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
]);

/**
 * The most of a 429's body that is read. OpenAI's error bodies are a few hundred bytes; a longer
 * one is not read through, and is taken for a plain rate limit.
 */
export const QUOTA_BODY_MAX_BYTES = 64 * 1024;

/**
 * Whether a 429's body says the quota is spent: its `error.code`, or its `error.type`, is on
 * QUOTA_SPENT. Anything else is a rate limit: a body that is not JSON, one over
 * QUOTA_BODY_MAX_BYTES, by its declared length or as it is read, and one still unread when the
 * request's own time limit runs out. The body is read here and dropped: nothing of it leaves this
 * function but the yes or no.
 */
async function quotaSpent(response: Response, signal: AbortSignal): Promise<boolean> {
  try {
    const text = await boundedText(response, signal, QUOTA_BODY_MAX_BYTES);
    if (text === undefined) {
      return false;
    }
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || !isRecord(parsed.error)) {
      return false;
    }
    const { code, type } = parsed.error;
    return (
      (typeof code === "string" && QUOTA_SPENT.has(code)) ||
      (typeof type === "string" && type === "insufficient_quota")
    );
  } catch {
    return false;
  }
}

/**
 * At most `max` bytes of a body as text, read from its stream and given up as soon as the stream
 * passes `max` or `signal` (the request's own time limit) ends it. Undefined then, and when the
 * body declares a longer `content-length` or cannot be read: the reader is cancelled either way.
 */
async function boundedText(
  response: Response,
  signal: AbortSignal,
  max: number,
): Promise<string | undefined> {
  const body = response.body;
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (!body || (Number.isFinite(declared) && declared > max)) {
    await body?.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = body.getReader();
  const ended = new Promise<"ended">((resolve) => {
    if (signal.aborted) {
      resolve("ended");
    } else {
      signal.addEventListener("abort", () => resolve("ended"), { once: true });
    }
  });
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), ended]);
      if (next === "ended") {
        return undefined;
      }
      if (next.done) {
        break;
      }
      total += next.value.byteLength;
      if (total > max) {
        return undefined;
      }
      parts.push(next.value);
    }
  } catch {
    return undefined;
  } finally {
    reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}

/**
 * The longest wait the adapter reports, in seconds: a day. A longer Retry-After is still a wait,
 * and is reported as this, which the runner cuts to RETRY_AFTER_MAX_SECONDS in its turn.
 */
export const RETRY_AFTER_LONGEST_SECONDS = 86_400;
/** A number of seconds of any length, whole or with a fraction, 0 or more. */
const RETRY_AFTER_SECONDS = /^[0-9]+(\.[0-9]+)?$/;
/**
 * An HTTP date in the one form RFC 9110 says a sender generates (IMF-fixdate). The two obsolete
 * forms a recipient may also read (RFC 850's and asctime's) are ignored on purpose: such a header
 * gives no wait, and the event waits by our own spacing (nextTryAt in src/agent/runner.ts).
 */
const RETRY_AFTER_DATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), [0-9]{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/;

/**
 * The provider's Retry-After as a whole number of seconds from `now`, rounded up and at most
 * RETRY_AFTER_LONGEST_SECONDS: a number of seconds, or an HTTP date that is a real date (written
 * back by toUTCString it is the same text, so "31 Feb" is refused; a date already past is a wait of
 * 0). Undefined when there is no header or it cannot be read as a wait from 0 seconds up. Only the
 * number leaves here.
 */
export function readRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null) {
    return undefined;
  }
  const text = value.trim();
  if (RETRY_AFTER_SECONDS.test(text)) {
    const seconds = Math.ceil(Number(text));
    return Number.isFinite(seconds)
      ? Math.min(seconds, RETRY_AFTER_LONGEST_SECONDS)
      : RETRY_AFTER_LONGEST_SECONDS;
  }
  if (RETRY_AFTER_DATE.test(text)) {
    const at = Date.parse(text);
    if (!Number.isFinite(at) || new Date(at).toUTCString() !== text) {
      return undefined;
    }
    return Math.min(Math.max(0, Math.ceil((at - now) / 1000)), RETRY_AFTER_LONGEST_SECONDS);
  }
  return undefined;
}

/** OpenAI's own rule for a function's name. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** Visible ASCII with no spaces. The ids the live API sent were far shorter than 200. */
const CALL_ID = /^[!-~]{1,200}$/;
/**
 * The most tokens one response may report on either side. No real response comes near it.
 * It keeps the runner's sum over a run's turns exact, which a few counts near the largest
 * safe integer would not.
 */
const MAX_TOKEN_COUNT = 1_000_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The token counts, which the runner adds up and stores. A count that is not a plain whole
 * number would be joined on as text or break the write, and the database's error would
 * then quote it. Other fields inside `usage` are ignored.
 */
function readUsage(usage: unknown): ModelResponse["usage"] {
  if (usage === undefined || usage === null) {
    return undefined;
  }
  if (!isRecord(usage)) {
    throw new Error(MALFORMED_USAGE);
  }
  const inputTokens = count(usage.input_tokens);
  const outputTokens = count(usage.output_tokens);
  return { inputTokens, outputTokens, ...readCacheCounts(usage.input_tokens_details, inputTokens) };
}

/**
 * How much of the input was read from the provider's prompt cache and written to it. These
 * two are bookkeeping, so nothing about them may fail a customer's run: when they cannot
 * be read as two whole numbers that fit inside the input, both are left out, the answer is
 * used as it is, and the run stores no cache counts. No details at all means nothing was
 * read and nothing written.
 */
function readCacheCounts(
  details: unknown,
  inputTokens: number,
): { cachedInputTokens?: number; cacheWriteTokens?: number } {
  if (details === undefined || details === null) {
    return { cachedInputTokens: 0, cacheWriteTokens: 0 };
  }
  if (!isRecord(details)) {
    return {};
  }
  const cached = details.cached_tokens === undefined ? 0 : details.cached_tokens;
  const written = details.cache_write_tokens === undefined ? 0 : details.cache_write_tokens;
  if (!isCount(cached) || !isCount(written) || cached + written > inputTokens) {
    return {};
  }
  return { cachedInputTokens: cached, cacheWriteTokens: written };
}

const MALFORMED_USAGE = "the model's response had token counts that were not whole numbers";

function isCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_TOKEN_COUNT
  );
}

function count(value: unknown): number {
  if (value === undefined) {
    return 0;
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_TOKEN_COUNT
  ) {
    throw new Error(MALFORMED_USAGE);
  }
  return value;
}

function toInputItems(message: ModelMessage): InputItem[] {
  switch (message.role) {
    case "user":
      return [{ role: "user", content: message.content }];
    case "assistant":
      return [{ role: message.role, content: message.content }];
    case "state":
      // Code's note for the run, never the buyer's message: a developer message, as a plain string.
      return [{ role: "developer", content: message.content }];
    case "assistant_tool_calls":
      return message.calls.map((call) => ({
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: call.arguments,
      }));
    case "tool":
      return [{ type: "function_call_output", call_id: message.callId, output: message.content }];
  }
}
