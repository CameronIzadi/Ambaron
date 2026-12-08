// Retell's adapter for placing a call (src/voice/retell.ts; docs/voice.md, "The provider: Retell").
// Nothing reaches the network: every answer is a stand-in for fetch. Every key and number is made up.

import { describe, expect, it } from "vitest";
import { DefiniteFailure } from "../src/channels/types.js";
import type { OutgoingCall } from "../src/voice/provider.js";
import {
  RETELL_AGENT_SETUP,
  RETELL_VARIABLES,
  RetellCalls,
  retellVariables,
} from "../src/voice/retell.js";

const KEY = "key_made_up_0123456789abcdef";
const FROM = "+15552220000";

function call(over: Partial<OutgoingCall> = {}): OutgoingCall {
  return {
    callKey: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
    to: "+13055550123",
    maxSeconds: 600,
    brief: {
      opening:
        "Hi, this is Ambaron, an AI assistant calling on behalf of a customer. Just so you know, this call is recorded.",
      businessName: "Example Auto Repair",
      purpose: "A customer would like a price for front brake pads on a 2019 Honda Civic.",
      mayShare: ["The car is a 2019 Honda Civic.", "The customer is in ZIP code 33130."],
      questions: ["What would front brake pads cost?", "When could you take the car?"],
      closing: "Understood, we will not call again. Goodbye.",
      voicemail: null,
      callbackNumber: "+15553330000",
    },
    ...over,
  };
}

type Seen = { url: string; init: RequestInit };

function fetchAnswering(status: number, body: string, seen: Seen[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return new Response(body, { status });
  }) as typeof fetch;
}

function adapter(fetchFn: typeof fetch, timeoutMs?: number) {
  return new RetellCalls({
    apiKey: KEY,
    agentId: "agent_made_up",
    fromNumber: FROM,
    fetch: fetchFn,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

async function failureOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a failure");
}

/** No error may carry the key, a number, the brief's words or anything Retell wrote. */
function expectNothingSecret(error: Error) {
  for (const secret of [
    KEY,
    FROM,
    "+13055550123",
    "+15553330000",
    "3055550123",
    "brake",
    "Example Auto",
    "Ambaron, an AI",
    "SECRET_FROM_RETELL",
  ]) {
    expect(error.message).not.toContain(secret);
  }
}

describe("RetellCalls.place", () => {
  it("sends one create-phone-call request with the documented fields", async () => {
    const seen: Seen[] = [];
    const answer = await adapter(
      fetchAnswering(
        201,
        JSON.stringify({ call_id: "call_abc123", call_status: "registered" }),
        seen,
      ),
    ).place(call());
    expect(answer).toEqual({ providerCallId: "call_abc123" });
    expect(seen).toHaveLength(1);
    const [request] = seen;
    expect(request?.url).toBe("https://api.retellai.com/v2/create-phone-call");
    expect(request?.init.method).toBe("POST");
    expect(request?.init.redirect).toBe("error");
    expect(request?.init.headers).toEqual({
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
    });
    const body = JSON.parse(String(request?.init.body));
    expect(body).toEqual({
      from_number: FROM,
      to_number: "+13055550123",
      override_agent_id: "agent_made_up",
      idempotency_key: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      metadata: { callKey: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2" },
      retell_llm_dynamic_variables: {
        opening:
          "Hi, this is Ambaron, an AI assistant calling on behalf of a customer. Just so you know, this call is recorded.",
        business_name: "Example Auto Repair",
        purpose: "A customer would like a price for front brake pads on a 2019 Honda Civic.",
        may_share: "The car is a 2019 Honda Civic.\nThe customer is in ZIP code 33130.",
        questions: "1. What would front brake pads cost?\n2. When could you take the car?",
        closing: "Understood, we will not call again. Goodbye.",
        voicemail: "",
        callback_number: "+15553330000",
      },
      // Retell speaks the opening itself, before the model is asked anything (Create Phone
      // Call's `agent_override.retell_llm.begin_message`), so it is said word for word.
      agent_override: {
        agent: { max_call_duration_ms: 600_000 },
        retell_llm: {
          start_speaker: "agent",
          begin_message:
            "Hi, this is Ambaron, an AI assistant calling on behalf of a customer. Just so you know, this call is recorded.",
        },
      },
      honor_internal_dnc: true,
    });
    // Every value Retell is given is text, as its dynamic variables require.
    for (const value of Object.values(body.retell_llm_dynamic_variables)) {
      expect(typeof value).toBe("string");
    }
  });

  it("names every CallBrief field as a variable the agent's prompt reads, and no other", () => {
    expect(Object.keys(retellVariables(call().brief)).sort()).toEqual([...RETELL_VARIABLES].sort());
    // The voicemail line is sent and not read while the agent hangs up on voicemail (docs/voice.md).
    for (const name of RETELL_VARIABLES.filter((v) => v !== "voicemail")) {
      expect(RETELL_AGENT_SETUP.prompt).toContain(`{{${name}}}`);
    }
    const named = [...RETELL_AGENT_SETUP.prompt.matchAll(/\{\{([a-z_]+)\}\}/g)].map((m) => m[1]);
    expect(new Set(named)).toEqual(new Set(RETELL_VARIABLES.filter((v) => v !== "voicemail")));
  });

  it("sets the agent up on Retell's own LLM, the one engine whose override takes begin_message", () => {
    expect(RETELL_AGENT_SETUP.responseEngine).toBe("retell-llm");
    // The model is told the opening was said for it, so it does not say it a second time.
    expect(RETELL_AGENT_SETUP.prompt).toContain("said for you when the call is answered");
  });

  it("tells an answered call the callback number once, at its end, and apologizes in US English", () => {
    const lines = RETELL_AGENT_SETUP.prompt.split("\n");
    expect(lines.at(-1)).toBe(
      "When every question is answered, thank them, tell them once that they can reach Ambaron at {{callback_number}}, said digit by digit, and call end_call.",
    );
    expect(RETELL_AGENT_SETUP.prompt).toContain("apologize once");
    expect(RETELL_AGENT_SETUP.prompt).not.toContain("apologise");
  });

  it("sends a voicemail line when the brief has one", async () => {
    const seen: Seen[] = [];
    const withLine = call();
    withLine.brief.voicemail = "Sorry we missed you.";
    await adapter(fetchAnswering(201, JSON.stringify({ call_id: "call_1" }), seen)).place(withLine);
    expect(JSON.parse(String(seen[0]?.init.body)).retell_llm_dynamic_variables.voicemail).toBe(
      "Sorry we missed you.",
    );
  });

  it("drops a trailing slash from the base address", async () => {
    const seen: Seen[] = [];
    await new RetellCalls({
      apiKey: KEY,
      agentId: "agent_made_up",
      fromNumber: FROM,
      baseUrl: "https://retell.example/",
      fetch: fetchAnswering(201, JSON.stringify({ call_id: "call_1" }), seen),
    }).place(call());
    expect(seen[0]?.url).toBe("https://retell.example/v2/create-phone-call");
  });

  describe("refuses before sending, as a DefiniteFailure, and sends nothing", () => {
    const cases: [string, OutgoingCall][] = [
      ["a short key", call({ callKey: "abcd" })],
      ["a key with a colon", call({ callKey: "abc:defgh" })],
      ["a key over 200", call({ callKey: "a".repeat(201) })],
      ["a number not in E.164", call({ to: "3055550123" })],
      ["a number outside the US", call({ to: "+442071234567" })],
      ["our own number", call({ to: FROM })],
      ["a call under a minute", call({ maxSeconds: 59 })],
      ["a call over two hours", call({ maxSeconds: 7201 })],
      ["a fractional limit", call({ maxSeconds: 90.5 })],
      [
        "the callback is the dialer's own",
        call({ brief: { ...call().brief, callbackNumber: FROM } }),
      ],
      ["a bad callback", call({ brief: { ...call().brief, callbackNumber: "+1555" } })],
      ["an empty opening", call({ brief: { ...call().brief, opening: "  " } })],
      ["an empty business name", call({ brief: { ...call().brief, businessName: "" } })],
      ["an empty purpose", call({ brief: { ...call().brief, purpose: "" } })],
      ["an empty closing", call({ brief: { ...call().brief, closing: "" } })],
      ["no questions", call({ brief: { ...call().brief, questions: [] } })],
      ["an empty question", call({ brief: { ...call().brief, questions: ["ok", " "] } })],
      ["an empty line to share", call({ brief: { ...call().brief, mayShare: [""] } })],
      [
        "a placeholder in the words",
        call({ brief: { ...call().brief, purpose: "Price for {{opening}}" } }),
      ],
      ["a brief too long", call({ brief: { ...call().brief, purpose: "x".repeat(16_001) } })],
    ];
    for (const [name, value] of cases) {
      it(name, async () => {
        const seen: Seen[] = [];
        const error = await failureOf(
          adapter(fetchAnswering(201, JSON.stringify({ call_id: "c" }), seen)).place(value),
        );
        expect(error).toBeInstanceOf(DefiniteFailure);
        expect(error.message).toMatch(/^not sent to Retell: /);
        expect(seen).toHaveLength(0);
        expectNothingSecret(error);
      });
    }
  });

  describe("reads each answer", () => {
    const retellError = (message: string) => JSON.stringify({ status: "error", message });

    for (const status of [400, 404, 409, 422]) {
      it(`${status} with Retell's error body is a refusal of this call`, async () => {
        const error = await failureOf(
          adapter(fetchAnswering(status, retellError(`SECRET_FROM_RETELL ${KEY}`))).place(call()),
        );
        expect(error).toBeInstanceOf(DefiniteFailure);
        const failure = error as DefiniteFailure;
        expect(failure.message).toBe(`Retell refused the call and placed nothing: HTTP ${status}`);
        expect(failure.failureCode).toBe("provider_refused");
        expect(failure.accountRefused).toBe(false);
        expectNothingSecret(error);
      });
    }

    for (const status of [401, 402, 403]) {
      it(`${status} with Retell's error body is a refusal of the whole account`, async () => {
        const error = (await failureOf(
          adapter(fetchAnswering(status, retellError("Trial has ended"))).place(call()),
        )) as DefiniteFailure;
        expect(error).toBeInstanceOf(DefiniteFailure);
        expect(error.accountRefused).toBe(true);
        expect(error.failureCode).toBe("provider_refused");
      });
    }

    const unknowns: [string, number, string][] = [
      ["429, which may have queued a call", 429, retellError("Account rate limited")],
      ["408", 408, retellError("timeout")],
      ["500", 500, retellError("An unexpected server error occurred.")],
      ["503 with no body", 503, ""],
      ["400 with no body", 400, ""],
      [
        "400 with a body not in Retell's shape",
        400,
        JSON.stringify({ error: "SECRET_FROM_RETELL" }),
      ],
      ["400 that is not JSON", 400, "<html>SECRET_FROM_RETELL</html>"],
      ["a redirect", 302, ""],
    ];
    for (const [name, status, body] of unknowns) {
      it(`${name} leaves it unknown`, async () => {
        const error = await failureOf(adapter(fetchAnswering(status, body)).place(call()));
        expect(error).not.toBeInstanceOf(DefiniteFailure);
        expect(error.message).toBe(
          `HTTP ${status} is not a clear refusal by Retell, so it is not known whether the call was placed`,
        );
        expectNothingSecret(error);
      });
    }

    const placedUnmatched: [string, string][] = [
      ["no body", ""],
      ["no call id", JSON.stringify({ call_status: "registered" })],
      ["an id with spaces", JSON.stringify({ call_id: "call id" })],
      ["an empty id", JSON.stringify({ call_id: "" })],
      ["an id that is a number", JSON.stringify({ call_id: 42 })],
      ["our own key as the id", JSON.stringify({ call_id: KEY })],
      ["an id beside an error", JSON.stringify({ call_id: "call_1", status: "error" })],
    ];
    for (const [name, body] of placedUnmatched) {
      it(`a 2xx with ${name} is unknown`, async () => {
        const error = await failureOf(adapter(fetchAnswering(201, body)).place(call()));
        expect(error).not.toBeInstanceOf(DefiniteFailure);
        expect(error.message).toBe(
          "Retell answered HTTP 201 without a call id in its form, so the call was probably placed and cannot be matched",
        );
        expectNothingSecret(error);
      });
    }

    it("a failure on the way is unknown, and the transport's words are not kept", async () => {
      const throwing = (async () => {
        throw new Error(`connect ECONNRESET SECRET_FROM_RETELL ${KEY}`);
      }) as typeof fetch;
      const error = await failureOf(adapter(throwing).place(call()));
      expect(error).not.toBeInstanceOf(DefiniteFailure);
      expect(error.message).toBe(
        "the request to Retell failed on the way, so it is not known whether the call was placed",
      );
      expectNothingSecret(error);
    });

    it("no answer in time is unknown, and the request is aborted", async () => {
      let signal: AbortSignal | undefined;
      const hanging = ((_url: unknown, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      }) as typeof fetch;
      const error = await failureOf(adapter(hanging, 20).place(call()));
      expect(error).not.toBeInstanceOf(DefiniteFailure);
      expect(error.message).toBe(
        "Retell did not answer in time, so it is not known whether the call was placed",
      );
      expect(signal?.aborted).toBe(true);
    });
  });
});

describe("RETELL_AGENT_SETUP", () => {
  it("declares the post-call analysis exactly as CallAnalysis reads it", () => {
    expect(
      RETELL_AGENT_SETUP.postCallAnalysisData.map((field) => [
        field.name,
        field.type,
        field.required,
      ]),
    ).toEqual([
      ["refused_ai", "boolean", true],
      ["asked_not_to_call", "boolean", true],
      ["wrong_number", "boolean", true],
      ["closed", "boolean", true],
      ["quoted_cents", "number", false],
      ["booked_for", "string", false],
      ["car_available", "boolean", false],
      ["written_quote_agreed", "boolean", false],
      ["summary", "string", true],
    ]);
  });

  it("hangs up on voicemail, navigates menus and stops on a request", () => {
    expect(RETELL_AGENT_SETUP.voicemailOption).toEqual({ action: "hangup" });
    expect(RETELL_AGENT_SETUP.ivrOption).toBeNull();
    expect(RETELL_AGENT_SETUP.enableDncDetection).toBe(true);
    expect(RETELL_AGENT_SETUP.prompt).toContain("press_digit");
    expect(RETELL_AGENT_SETUP.prompt).toContain("wait until every option has been read");
    expect(RETELL_AGENT_SETUP.prompt).toContain("confirm once");
    expect(RETELL_AGENT_SETUP.webhookEvents).toEqual([
      "call_started",
      "call_ended",
      "call_analyzed",
    ]);
  });
});
