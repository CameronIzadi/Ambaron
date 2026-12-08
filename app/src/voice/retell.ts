// Retell's adapter for placing a call (docs/voice.md, "The provider: Retell"). One request to
// Retell's create-phone-call, under our call key as Retell's idempotency key, and never a second:
// an unknown outcome is never retried (AGENTS.md, rule 3). What the agent says comes only from
// the CallBrief, as dynamic variables that the agent's prompt (RETELL_AGENT_SETUP) reads and
// nothing else. Nothing here has met Retell: every field is from Retell's own pages as read on
// 2026-12-08 (the research is output/research/retell-adapter.md, not committed).

import { DefiniteFailure } from "../channels/types.js";
import type { CallBrief, CallPlacer, OutgoingCall } from "./provider.js";

export const RETELL_DEFAULT_BASE_URL = "https://api.retellai.com";

/** Our call key, and Retell's idempotency key (Retell allows 5 to 255 of the same characters). */
export const CALL_KEY = /^[A-Za-z0-9_-]{5,200}$/;

/** A US number in E.164: Retell's own numbers call the US only (its Create Phone Call page). */
const US_NUMBER = /^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/;

/** Retell's id for a call, in the shape we keep: nothing that could carry a sentence. */
const CALL_ID = /^[A-Za-z0-9_-]{1,200}$/;

/**
 * Retell's bounds on `max_call_duration_ms`, in seconds: "The minimum value allowed is 60,000 ms
 * (1 min), and maximum value allowed is 7,200,000 (2 hours)" (Create Agent, read 2026-12-08).
 */
export const RETELL_MIN_CALL_SECONDS = 60;
export const RETELL_MAX_CALL_SECONDS = 7200;

/**
 * The most the brief's words may weigh together. Retell's limit is 400 KB for every dynamic
 * variable of a call; a brief is a few hundred words, so anything near this is a fault of ours.
 */
const BRIEF_MAX_CHARACTERS = 16_000;

/**
 * The dynamic variables the agent's prompt reads, by name: every field of the CallBrief, as text.
 * RETELL_AGENT_SETUP's prompt names exactly these.
 */
export const RETELL_VARIABLES = [
  "opening",
  "business_name",
  "purpose",
  "may_share",
  "questions",
  "closing",
  "voicemail",
  "callback_number",
] as const;

export type RetellVariables = Record<(typeof RETELL_VARIABLES)[number], string>;

/** The brief as Retell's string-only dynamic variables (docs/voice.md says how each is written). */
export function retellVariables(brief: CallBrief): RetellVariables {
  return {
    opening: brief.opening,
    business_name: brief.businessName,
    purpose: brief.purpose,
    may_share: brief.mayShare.join("\n"),
    questions: brief.questions.map((question, index) => `${index + 1}. ${question}`).join("\n"),
    closing: brief.closing,
    // An empty string replaces the placeholder with nothing (Retell's dynamic variables page); the
    // agent hangs up on voicemail whatever this says unless its setup leaves a message.
    voicemail: brief.voicemail ?? "",
    callback_number: brief.callbackNumber,
  };
}

export interface RetellCallsOptions {
  apiKey: string;
  /** The agent every call uses (RETELL_AGENT_ID), set up once as RETELL_AGENT_SETUP says. */
  agentId: string;
  /** The Retell number calls are placed from (RETELL_FROM_NUMBER). */
  fromNumber: string;
  baseUrl?: string;
  /** The longest the request may take. Defaults to 55 seconds, inside the outbox's 60. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** HTTP statuses whose refusal is of the whole account, which only the owner can put right. */
const ACCOUNT_STATUSES = new Set([401, 402, 403]);

/**
 * A 4xx that is never read as a refusal: 408 (the request may have been taken before the server
 * gave up on us) and 429 (no Retell page says a throttled request created no call: its concurrency
 * page says only that a call over the limit is "rejected", without naming the answer). A call that
 * did start still reports by webhook with its key, so reading these as unknown loses nothing.
 */
const NEVER_A_REFUSAL = new Set([408, 429]);

/**
 * Places calls through Retell. A DefiniteFailure means Retell refused, or the call was never
 * offered to it; any other error means it is not known whether the call was placed. No error from
 * here carries the key, a number, the brief's words or anything Retell wrote: only fixed words and
 * the HTTP status.
 */
export class RetellCalls implements CallPlacer {
  readonly name = "retell";
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(private readonly options: RetellCallsOptions) {
    this.url = `${(options.baseUrl ?? RETELL_DEFAULT_BASE_URL).replace(/\/+$/, "")}/v2/create-phone-call`;
    this.timeoutMs = options.timeoutMs ?? 55_000;
    this.fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  async place(call: OutgoingCall): Promise<{ providerCallId: string }> {
    const body = this.requestBody(call);

    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Ends the wait even if the transport ignores the abort signal.
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error("timed out"));
      }, this.timeoutMs);
    });
    tooLong.catch(() => {});

    let status: number;
    let text: string;
    try {
      [status, text] = await Promise.race([
        this.fetch(this.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.options.apiKey}`,
            "Content-Type": "application/json",
          },
          body,
          redirect: "error",
          signal: abort.signal,
        }).then(async (response) => [response.status, await response.text()] as const),
        tooLong,
      ]);
    } catch {
      // The transport's own words are not passed on. Retell's page: "If a call creation request
      // times out, it may have succeeded before the connection was lost."
      throw new Error(
        abort.signal.aborted
          ? "Retell did not answer in time, so it is not known whether the call was placed"
          : "the request to Retell failed on the way, so it is not known whether the call was placed",
      );
    } finally {
      clearTimeout(timer);
    }

    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      answer = undefined;
    }

    if (status >= 200 && status < 300) {
      const id = isRecord(answer) ? answer.call_id : undefined;
      if (
        typeof id !== "string" ||
        !CALL_ID.test(id) ||
        id === this.options.apiKey ||
        (isRecord(answer) && answer.status === "error")
      ) {
        throw new Error(
          `Retell answered HTTP ${status} without a call id in its form, so the call was probably placed and cannot be matched`,
        );
      }
      return { providerCallId: id };
    }

    if (status >= 400 && status < 500 && !NEVER_A_REFUSAL.has(status) && isRetellError(answer)) {
      throw new DefiniteFailure(`Retell refused the call and placed nothing: HTTP ${status}`, {
        failureCode: "provider_refused",
        accountRefused: ACCOUNT_STATUSES.has(status),
      });
    }

    throw new Error(
      `HTTP ${status} is not a clear refusal by Retell, so it is not known whether the call was placed`,
    );
  }

  /** The request's body, or a DefiniteFailure before anything is sent. */
  private requestBody(call: OutgoingCall): string {
    if (!CALL_KEY.test(call.callKey)) {
      throw new DefiniteFailure(
        "not sent to Retell: the call key must be 5 to 200 letters, digits, _ or -",
      );
    }
    if (!US_NUMBER.test(call.to)) {
      throw new DefiniteFailure(
        "not sent to Retell: the number called is not a US number in E.164",
      );
    }
    if (!US_NUMBER.test(call.brief.callbackNumber)) {
      throw new DefiniteFailure(
        "not sent to Retell: the callback number is not a US number in E.164",
      );
    }
    if (call.brief.callbackNumber === this.options.fromNumber) {
      // 47 CFR 64.1200(b)(2): the number given must not be the dialer's own.
      throw new DefiniteFailure(
        "not sent to Retell: the callback number is the number the call is placed from",
      );
    }
    if (call.to === this.options.fromNumber) {
      throw new DefiniteFailure("not sent to Retell: the number called is our own");
    }
    if (
      !Number.isInteger(call.maxSeconds) ||
      call.maxSeconds < RETELL_MIN_CALL_SECONDS ||
      call.maxSeconds > RETELL_MAX_CALL_SECONDS
    ) {
      throw new DefiniteFailure(
        `not sent to Retell: the longest call must be a whole number of seconds from ${RETELL_MIN_CALL_SECONDS} to ${RETELL_MAX_CALL_SECONDS}`,
      );
    }
    const brief = call.brief;
    for (const [name, value] of [
      ["opening", brief.opening],
      ["business name", brief.businessName],
      ["purpose", brief.purpose],
      ["closing", brief.closing],
    ] as const) {
      if (value.trim() === "") {
        throw new DefiniteFailure(`not sent to Retell: the brief's ${name} is empty`);
      }
    }
    if (brief.questions.length === 0 || brief.questions.some((q) => q.trim() === "")) {
      throw new DefiniteFailure("not sent to Retell: the brief has no questions, or an empty one");
    }
    if (brief.mayShare.some((line) => line.trim() === "")) {
      throw new DefiniteFailure("not sent to Retell: a line the brief may share is empty");
    }
    const variables = retellVariables(brief);
    const size = Object.values(variables).reduce((total, value) => total + value.length, 0);
    if (size > BRIEF_MAX_CHARACTERS) {
      throw new DefiniteFailure(
        `not sent to Retell: the brief is longer than ${BRIEF_MAX_CHARACTERS} characters`,
      );
    }
    // A placeholder in the brief's own words would be filled by Retell from another variable.
    if (Object.values(variables).some((value) => value.includes("{{"))) {
      throw new DefiniteFailure("not sent to Retell: the brief's words hold a placeholder");
    }
    return JSON.stringify({
      from_number: this.options.fromNumber,
      to_number: call.to,
      override_agent_id: this.options.agentId,
      idempotency_key: call.callKey,
      metadata: { callKey: call.callKey },
      retell_llm_dynamic_variables: variables,
      agent_override: {
        agent: { max_call_duration_ms: call.maxSeconds * 1000 },
        // The opening is the agent's first sentence on this call, whatever the agent's own set-up
        // says: Retell's Create Phone Call takes agent_override.retell_llm.begin_message ("First
        // utterance said by the agent in the call") with start_speaker "agent", for a Retell LLM
        // agent (read 2026-12-08). So the sentence that says an AI is calling, and for whom, never
        // rests on the dashboard.
        retell_llm: { start_speaker: "agent", begin_message: brief.opening },
      },
      // A number Retell's own stop detection marked is refused with a 400 even if our list missed
      // it. Ambaron's own list (docs/reaching.md) stays the rule.
      honor_internal_dnc: true,
    });
  }
}

/** Retell's documented error body: `status` "error" and a `message` (Create Phone Call). */
function isRetellError(body: unknown): boolean {
  return isRecord(body) && body.status === "error" && typeof body.message === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One analysis field the agent fills after a call, as Retell's post_call_analysis_data takes it. */
export interface RetellAnalysisField {
  type: "boolean" | "number" | "string";
  name: string;
  description: string;
  /** Retell's own: "Whether this data is required. Defaults to true." */
  required: boolean;
}

/**
 * What the owner sets on the one Retell agent (RETELL_AGENT_ID), once, in Retell's dashboard or
 * by its Create Agent API by hand. Nothing in the app sends it: it is data that docs/voice.md
 * prints and a test holds against the reader (the analysis names) and the request (the variables).
 */
export const RETELL_AGENT_SETUP = {
  /**
   * The agent's response engine: a Retell LLM, the one kind whose per-call override takes
   * begin_message (Create Phone Call's agent_override.retell_llm; a conversation flow's override
   * lists no begin_message). Each call sends the opening as its first sentence that way.
   */
  responseEngine: "retell-llm",
  /**
   * The agent's whole prompt. It speaks only the brief's variables, in this order, and invents
   * nothing: no price, name, number or promise that is not in a variable.
   */
  prompt: [
    "You are a phone assistant that says only what this prompt and its variables give you. Never invent a price, a name, a phone number, a time or a promise. Never agree to a price or book anything that is not asked below.",
    "",
    "Your first sentence, said for you when the call is answered, is: {{opening}} Do not say it again unless they ask who is calling; then say it exactly.",
    "Then confirm you have reached {{business_name}}. If they say this is not {{business_name}}, apologize once and call end_call.",
    "Then say what the call is for: {{purpose}}",
    "You may share only these facts, and only if asked or needed to answer the questions:",
    "{{may_share}}",
    "Ask these questions, one at a time, in this order, and listen to each answer:",
    "{{questions}}",
    "If they ask how to reach us, give this number, digit by digit: {{callback_number}}",
    "If they say they do not take calls from an AI, or ask not to be called again, confirm once that you will not call again, say exactly: {{closing}}, and call end_call.",
    "If a phone menu answers, wait until every option has been read, then press the digit for sales (for a car dealer) or service (for a repair shop) with press_digit. If no option fits, press the digit for the operator. If you are put on hold, wait silently and answer NO_RESPONSE_NEEDED.",
    "When every question is answered, thank them, tell them once that they can reach Ambaron at {{callback_number}}, said digit by digit, and call end_call.",
  ].join("\n"),
  /** The agent's longest call, as a backstop to the per-call override the adapter sends. */
  maxCallDurationMs: 600_000,
  /** Voicemail: hang up and leave nothing (Retell's voicemail_option, action "hangup"). */
  voicemailOption: { action: "hangup" },
  /**
   * A phone menu is navigated, not hung up on, so Retell's ivr_option (whose only action is
   * hang up) is left unset; the prompt's press_digit line navigates it.
   */
  ivrOption: null,
  /** The press_digit tool's wait before pressing, in ms: the longest Retell allows (0 to 5000). */
  pressDigitDelayMs: 5000,
  /** Retell's own stop detection: a confirmed stop request ends the call as user_requested_dnc. */
  enableDncDetection: true,
  /** Ten minutes of silence after the agent spoke ends the call (hold music counts as sound). */
  endCallAfterSilenceMs: 600_000,
  /** Retell's default: 30 seconds of ringing, then dial_no_answer. */
  ringDurationMs: 30_000,
  /** The events this app reads; transcript_updated and transfers are not wanted. */
  webhookEvents: ["call_started", "call_ended", "call_analyzed"],
  /** The post-call analysis, matching CallAnalysis exactly by name and type (src/voice/provider.ts). */
  postCallAnalysisData: [
    {
      type: "boolean",
      name: "refused_ai",
      description:
        "True if the business said it does not take calls from an AI or automated caller.",
      required: true,
    },
    {
      type: "boolean",
      name: "asked_not_to_call",
      description: "True if the business asked not to be called again.",
      required: true,
    },
    {
      type: "boolean",
      name: "wrong_number",
      description: "True if the person who answered said this is not the business named.",
      required: true,
    },
    {
      type: "boolean",
      name: "closed",
      description: "True if the business said it is closed for the day or for good.",
      required: true,
    },
    {
      type: "number",
      name: "quoted_cents",
      description:
        "The one price the business stated for what was asked, as a whole number of US cents (for $189.50 write 18950). Leave empty if no price was stated.",
      required: false,
    },
    {
      type: "string",
      name: "booked_for",
      description:
        "The appointment time the business confirmed, as ISO 8601 with its UTC offset (for example 2026-12-09T14:30:00-05:00). Leave empty if nothing was booked.",
      required: false,
    },
    {
      type: "boolean",
      name: "car_available",
      description:
        "For a car dealer only: true if they said the car is still available, false if sold or unavailable. Leave empty if not said.",
      required: false,
    },
    {
      type: "boolean",
      name: "written_quote_agreed",
      description:
        "For a car dealer only: true if they agreed to send the price in writing, false if they refused. Leave empty if not discussed.",
      required: false,
    },
    {
      type: "string",
      name: "summary",
      description: "Two or three plain sentences on what was said. No phone numbers.",
      required: true,
    },
  ] satisfies RetellAnalysisField[],
  /** Retell stores transcripts, recordings and logs with personal details left out. */
  dataStorageSetting: "everything_except_pii",
} as const;
