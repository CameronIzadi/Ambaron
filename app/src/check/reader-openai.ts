import { z } from "zod";
import {
  checkReaderInput,
  costMicros,
  type DocumentReader,
  pagesOf,
  READER_MODEL_DEFAULT,
  READER_PRICES,
  type ReaderInput,
  type ReaderOutcome,
  type ReaderUsage,
  type ReadOptions,
} from "./reader.js";
import { readerAnswer, readingFromText } from "./reader-answer.js";
import { KIND_HINT_LINES, PAGE_TEXT_LINE, PICTURES_LINE, READER_RULES } from "./reader-rules.js";

export interface OpenAIReaderOptions {
  apiKey: string;
  /** Defaults to READER_MODEL_DEFAULT. Refused unless READER_PRICES has its price. */
  model?: string;
  /** Left out, the model's own default effort applies. */
  effort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
  /** How closely each picture is looked at. "original" is for the eval to compare, not chosen yet. */
  detail?: "high" | "original";
  /** Defaults to https://api.openai.com/v1 */
  baseUrl?: string;
  /** Defaults to READ_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Defaults to READ_MAX_OUTPUT_TOKENS. Reasoning counts against it too. */
  maxOutputTokens?: number;
  /** What the request is sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

/**
 * The longest a read may take. Several pictures read closely with reasoning take far longer than
 * a buyer's turn of text; a judgment, not a measured figure.
 */
export const READ_TIMEOUT_MS = 120_000;

/**
 * The most tokens one answer may use, reasoning included. A full quote of forty lines of each kind
 * is a few thousand tokens of JSON; the rest is room for reasoning. A judgment, not measured.
 */
export const READ_MAX_OUTPUT_TOKENS = 16_000;

/** The name of the schema in the request, which OpenAI asks for beside it. */
export const ANSWER_SCHEMA_NAME = "document_reading";

/**
 * A free check's reading of one document by OpenAI's Responses API, over plain HTTPS.
 *
 * NOTHING IN THIS FILE HAS MET THE LIVE API. Every field of the request and every part of the
 * answer read here follows OpenAI's own pages as an Opus worker read them on 2026-12-06
 * (output/research/check-document-reading.md): the images-vision guide (`input_image` with a
 * base64 data URL and `detail`; JPEG, PNG and WebP taken), the Structured Outputs guide
 * (`text.format` of type `json_schema` with `strict: true`; every property required, optional as a
 * union with null, `additionalProperties: false`, an object at the root, at most 10 levels; a
 * refusal comes as a content item of type `refusal`; an answer cut off has status `incomplete`),
 * and the data-controls page (`store: false` keeps no response object; the Files API is not
 * eligible for zero retention, which is why the pictures go in the request itself). The status and
 * usage reading is the same as src/agent/models/openai.ts, which has met the live API. Not known
 * from any page: whether `gpt-6.1-terra` takes `detail: "original"`, and its image-token multiplier,
 * so a read's cost is known only from the counts its answer reports.
 *
 * One request per read and no retry: a failure reports its cause and the visitor may try again.
 * The request has no tools and its answer goes only to code, so words on a page that ask for
 * something have nothing to reach; they are flagged in the reading and not followed.
 */
export class OpenAIDocumentReader implements DocumentReader {
  private readonly baseUrl: string;
  private readonly model: string;

  constructor(private readonly options: OpenAIReaderOptions) {
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    this.model = options.model ?? READER_MODEL_DEFAULT;
    if (!Object.hasOwn(READER_PRICES, this.model)) {
      throw new Error("the reader's model has no price, so its reads could not be counted");
    }
  }

  async read(input: ReaderInput, options: ReadOptions = {}): Promise<ReaderOutcome> {
    checkReaderInput(input);
    const send = this.options.fetch ?? globalThis.fetch;
    const ours = AbortSignal.timeout(this.options.timeoutMs ?? READ_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([ours, options.signal]) : ours;
    let response: Response;
    try {
      response = await send(`${this.baseUrl}/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(this.body(input, options)),
        // A 307 or 308 would have fetch send the whole document, and the key, again to wherever it
        // points. A redirect fails the request instead, and the read is unknown.
        redirect: "error",
        signal,
      });
    } catch {
      // A transport error, a redirect or a timeout. The runtime's words can repeat the key, so
      // none are kept.
      return { ok: false, cause: "unknown" };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, cause: "unknown", httpStatus: response.status };
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return { ok: false, cause: "unknown" };
    }
    return this.outcome(data, pagesOf(input));
  }

  /** The request's body, the same for every read of the same input. Public so tests can read it. */
  body(input: ReaderInput, options: ReadOptions = {}): Record<string, unknown> {
    const opening = [
      "pages" in input ? PICTURES_LINE : PAGE_TEXT_LINE,
      ...(options.kindHint ? [KIND_HINT_LINES[options.kindHint]] : []),
    ].join("\n");
    const content: Record<string, unknown>[] = [{ type: "input_text", text: opening }];
    if ("pages" in input) {
      for (const page of input.pages) {
        content.push({
          type: "input_image",
          image_url: `data:${page.type};base64,${Buffer.from(page.bytes).toString("base64")}`,
          detail: this.options.detail ?? "high",
        });
      }
    } else {
      content.push({ type: "input_text", text: quotedPageText(input.url, input.pageText) });
    }
    return {
      model: this.model,
      input: [
        { role: "developer", content: READER_RULES },
        { role: "user", content },
      ],
      text: {
        format: {
          type: "json_schema",
          name: ANSWER_SCHEMA_NAME,
          strict: true,
          schema: ANSWER_JSON_SCHEMA,
        },
      },
      // The provider keeps no response object; our own store keeps what the check needs.
      store: false,
      max_output_tokens: this.options.maxOutputTokens ?? READ_MAX_OUTPUT_TOKENS,
      ...(this.options.effort ? { reasoning: { effort: this.options.effort } } : {}),
    };
  }

  private outcome(data: unknown, pagesReceived: number): ReaderOutcome {
    if (!isRecord(data)) {
      return { ok: false, cause: "unknown" };
    }
    const usage = this.usage(data.usage);
    const withUsage = usage ? { usage } : {};
    // Before anything is read: a cut-off answer can hold half a reading, and only a completed one
    // is used at all.
    if (data.status === "incomplete" || isRecord(data.incomplete_details)) {
      return { ok: false, cause: "incomplete", ...withUsage };
    }
    if (data.status !== "completed" || (data.error !== undefined && data.error !== null)) {
      return { ok: false, cause: "unknown", ...withUsage };
    }
    if (!Array.isArray(data.output)) {
      return { ok: false, cause: "invalid_answer", ...withUsage };
    }
    const texts: string[] = [];
    for (const item of data.output as unknown[]) {
      if (!isRecord(item) || item.type !== "message") {
        continue;
      }
      if (!Array.isArray(item.content)) {
        return { ok: false, cause: "invalid_answer", ...withUsage };
      }
      for (const part of item.content as unknown[]) {
        if (isRecord(part) && part.type === "refusal") {
          return { ok: false, cause: "refused", ...withUsage };
        }
        if (isRecord(part) && part.type === "output_text") {
          if (typeof part.text !== "string") {
            return { ok: false, cause: "invalid_answer", ...withUsage };
          }
          texts.push(part.text);
        }
      }
    }
    if (texts.length !== 1) {
      return { ok: false, cause: "invalid_answer", ...withUsage };
    }
    const reading = readingFromText(texts[0] as string, pagesReceived);
    if (!reading) {
      return { ok: false, cause: "invalid_answer", ...withUsage };
    }
    return { ok: true, reading, usage };
  }

  /** The answer's token counts and their cost, or null when they cannot be read as counts. */
  private usage(value: unknown): ReaderUsage | null {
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
    const counts = { inputTokens, cachedInputTokens: cached, outputTokens };
    return { ...counts, costMicros: costMicros(this.model, counts) };
  }
}

/**
 * A page's text as one JSON value inside a fence. JSON quoting keeps every quote and line break of
 * the page inside the value, and a backquote is written as its escape so no run of them can close
 * the fence.
 */
export function quotedPageText(url: string, text: string): string {
  const json = JSON.stringify({ url, text }).replaceAll("`", "\\u0060");
  return `\`\`\`json\n${json}\n\`\`\``;
}

/** Keywords the strict subset takes, as the Structured Outputs guide lists them (2026-12-06). */
const STRICT_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "anyOf",
  "description",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
]);

/**
 * The answer's zod schema as JSON Schema in OpenAI's strict subset. zod writes nearly that already:
 * what is taken out is what the subset does not list (a string's longest, which tidyAnswer cuts
 * instead), and the bounds zod puts on every whole number, which say nothing. Every object is made
 * closed with every property required, whatever zod wrote.
 */
export function strictSchema(schema: z.ZodType): Record<string, unknown> {
  const strict = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map(strict);
    }
    if (!isRecord(node)) {
      return node;
    }
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (!STRICT_KEYWORDS.has(key)) {
        continue;
      }
      if (
        (key === "minimum" || key === "maximum") &&
        Math.abs(value as number) >= Number.MAX_SAFE_INTEGER
      ) {
        continue;
      }
      if (key === "properties" && isRecord(value)) {
        out.properties = Object.fromEntries(
          Object.entries(value).map(([name, inner]) => [name, strict(inner)]),
        );
      } else if (key === "items" || key === "anyOf") {
        out[key] = strict(value);
      } else {
        out[key] = value;
      }
    }
    if (out.type === "object" && isRecord(out.properties)) {
      out.required = Object.keys(out.properties);
      out.additionalProperties = false;
    }
    return out;
  };
  return strict(z.toJSONSchema(schema, { io: "output" })) as Record<string, unknown>;
}

/** Built once: the schema is the same for every read. */
export const ANSWER_JSON_SCHEMA = strictSchema(readerAnswer);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A token count: a whole number from 0 to a billion, as src/agent/models/openai.ts reads one. */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1e9;
}
