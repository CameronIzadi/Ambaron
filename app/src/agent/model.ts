// The seam to the language model. The runner depends on this interface only, so tests use a
// scripted model and production can use any provider.

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** The arguments as the model wrote them: a JSON string, not yet checked. */
  arguments: string;
}

/**
 * What a provider needs handed back, unchanged, with the tool outputs of one of its answers on
 * the next step of the same run: for OpenAI, the answer's output items with its encrypted
 * reasoning, which its guides say must be passed back with the tool outputs. Opaque to
 * everything but the adapter that made it: the runner copies it from the answer onto the
 * `assistant_tool_calls` message it pushes and reads nothing in it but the count for the
 * trace. It lives in the run's memory only, and is never stored, logged, traced or shown.
 */
export interface ProviderCarry {
  /** The adapter that made it. Another provider's adapter sends nothing of it. */
  readonly provider: string;
  /** The model the request named. It is handed back only to the same model. */
  readonly model: string;
  /** The answer's output items exactly as the provider returned them, in order. */
  readonly items: readonly unknown[];
  /** How many of the items are reasoning: a count for the trace, and nothing of what they say. */
  readonly reasoningItems: number;
}

export type ModelMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string }
  /**
   * The note code writes for a run: the time and what is known, as JSON. It is the last
   * item of a run's context, after the conversation, and it is never the buyer's message. A
   * provider is sent it as a developer message, not a user one.
   */
  | { role: "state"; content: string }
  | {
      role: "assistant_tool_calls";
      calls: ToolCall[];
      /** What the answer's provider needs handed back with these calls' outputs, if anything. */
      carry?: ProviderCarry | undefined;
    }
  | { role: "tool"; callId: string; content: string };

/**
 * How hard the model is asked to think before it answers. These are the values OpenAI's
 * Responses API reference lists. A given model accepts only some of them (see the table in
 * src/config.ts).
 */
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelRequest {
  model: string;
  /** The rules: the same for every customer and every run of one kind. */
  system: string;
  messages: ModelMessage[];
  tools: ToolSpec[];
  /** Left out, the provider's own default applies. */
  effort?: ReasoningEffort | undefined;
}

export interface ModelResponse {
  text?: string | undefined;
  toolCalls: ToolCall[];
  usage?:
    | {
        inputTokens: number;
        outputTokens: number;
        /** Input tokens read from the provider's prompt cache. A part of inputTokens. */
        cachedInputTokens?: number | undefined;
        /** Input tokens written to that cache. A part of inputTokens. */
        cacheWriteTokens?: number | undefined;
      }
    | undefined;
  /**
   * What the provider needs handed back with this answer's tool outputs on the next step of the
   * same run. Only an answer with tool calls carries one, and only when the adapter can send it
   * back whole.
   */
  carry?: ProviderCarry | undefined;
}

/** The note code wrote for the run this request belongs to, or "" when it holds none. */
export function stateNoteOf(request: Pick<ModelRequest, "messages">): string {
  for (const message of request.messages) {
    if (message.role === "state") {
      return message.content;
    }
  }
  return "";
}

/**
 * The last thing said in a request: its last item that is not the note code wrote. On a
 * run's first question that is usually the message, or the outside report, that started
 * the run. It is not guaranteed to be: the conversation shown is its newest messages, so
 * an older event that is run again after later messages were stored ends on those.
 */
export function lastSaid(
  request: Pick<ModelRequest, "messages">,
): Exclude<ModelMessage, { role: "state" }> | undefined {
  for (let at = request.messages.length - 1; at >= 0; at -= 1) {
    const message = request.messages[at];
    if (message && message.role !== "state") {
      return message;
    }
  }
  return undefined;
}

/**
 * The buyer's message as the model is given it, without the line code put in front of it. For a
 * stand-in model or a test that wants the buyer's words: nothing that decides anything for them
 * reads the model's view, only the stored text.
 */
export function withoutSentLine(content: string): string {
  return content.replace(/^\[The buyer sent this on [^\]\n]*\]\n/, "");
}

export interface ModelClient {
  respond(request: ModelRequest): Promise<ModelResponse>;
}

/**
 * Why a request to the model provider failed, as an adapter tells it apart from the HTTP status
 * and, for a 429, from the provider's own error code compared whole with a fixed list. A closed
 * list, so that the runner can store it on the event (events.failure_cause, whose CHECK holds the
 * same list) and depend on this seam rather than on one provider.
 *
 * - `key_refused`: the provider does not accept our key, or not for this organisation, address or
 *   region (HTTP 401 or 403).
 * - `quota_spent`: the account's credits, quota or spend limit is used up (a 429 the provider
 *   marks as such).
 * - `model_unknown`: the provider has no model of the name a setting gives (HTTP 404).
 * - `rate_limited`: any other 429. `provider_down`: a 5xx.
 * - `timed_out` and `not_completed`: no answer in time, or no answer at all.
 * - `other`: anything else, a 400 among them, which is a fault in our own request.
 */
export const MODEL_FAILURE_CAUSES = [
  "key_refused",
  "quota_spent",
  "model_unknown",
  "rate_limited",
  "provider_down",
  "timed_out",
  "not_completed",
  "other",
] as const;

export type ModelFailureCause = (typeof MODEL_FAILURE_CAUSES)[number];

/**
 * The causes that are the company's to act on, not the provider's and not a passing state: the
 * key, the quota and a model's name. An outage, a rate limit and a timeout pass by themselves.
 */
const OWNERS_CAUSES: ReadonlySet<string> = new Set<ModelFailureCause>([
  "key_refused",
  "quota_spent",
  "model_unknown",
]);

/** Whether a cause is one of the three the owner must act on himself (docs/owner.md). */
export function isOwnersCause(cause: unknown): cause is ModelFailureCause {
  return typeof cause === "string" && OWNERS_CAUSES.has(cause);
}

/**
 * A request to the model provider that failed. Its message is fixed wording, as every message an
 * adapter throws is, because it is stored in events.error and logged: nothing of the provider's
 * body, headers or the key is ever in it. `failure` says why, from the closed list, and
 * `retryAfterSeconds` is the provider's own word on how long to wait before asking again, when it
 * gave one that could be read: a whole number of seconds, 0 or more, and nothing else of it.
 */
export class ModelRequestFailed extends Error {
  override readonly name = "ModelRequestFailed";

  constructor(
    message: string,
    readonly failure: ModelFailureCause,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}
