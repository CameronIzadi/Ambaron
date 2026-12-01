// Why a request to OpenAI failed, as the client tells it apart (ModelRequestFailed), and the
// provider's Retry-After. Written from OpenAI's error-codes and rate-limits guides as read on
// 2026-12-01: no error answer has met the live API, and nothing here reaches it.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isOwnersCause, type ModelRequest, ModelRequestFailed } from "../src/agent/model.js";
import { OpenAIModel, readRetryAfter } from "../src/agent/models/openai.js";

// Made up for these tests. It is not a key, and nothing here reaches OpenAI.
const DUMMY_KEY = "test-key-not-real";
/** A phrase each body and header below carries, which must never come back out. */
const PRIVATE = "PRIVATE42";

const realFetch = vi.fn(() => {
  throw new Error("a test reached the real fetch");
});
beforeAll(() => {
  vi.stubGlobal("fetch", realFetch);
});
afterEach(() => {
  expect(realFetch).not.toHaveBeenCalled();
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const request: ModelRequest = {
  model: "gpt-6.1-sol",
  system: "You are Ambaron.",
  messages: [{ role: "user", content: "hello" }],
  tools: [],
};

/** 2026-12-01 12:00:00 UTC, the time a Retry-After date is read against. */
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

function answering(status: number, body: string, headers: Record<string, string> = {}) {
  return (async () => new Response(body, { status, headers })) as typeof fetch;
}

async function failureOf(fn: typeof fetch): Promise<ModelRequestFailed> {
  const model = new OpenAIModel({ apiKey: DUMMY_KEY, fetch: fn, now: () => NOW });
  const error: unknown = await model.respond(request).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof ModelRequestFailed)) {
    throw new Error("expected the request to fail with ModelRequestFailed");
  }
  return error;
}

/** Everything an error could show of itself: what is stored, logged or printed. */
function allOf(error: ModelRequestFailed): string {
  return [
    error.message,
    String(error),
    error.stack ?? "",
    String(error.cause),
    JSON.stringify(error),
    JSON.stringify(Object.entries(error)),
  ].join("\n");
}

function errorBody(fields: Record<string, unknown>): string {
  return JSON.stringify({ error: { message: `${PRIVATE} something`, ...fields } });
}

describe("why a request failed", () => {
  it("reads 401 and 403 as a key refused", async () => {
    for (const status of [401, 403]) {
      const error = await failureOf(
        answering(status, errorBody({ type: "invalid_request_error", code: "invalid_api_key" })),
      );
      expect(error.failure).toBe("key_refused");
      expect(error.message).toBe(`the model request failed with status ${status}`);
      expect(error.retryAfterSeconds).toBeUndefined();
    }
  });

  it("reads 404 as a model the provider does not have", async () => {
    const error = await failureOf(answering(404, errorBody({ code: "model_not_found" })));
    expect(error.failure).toBe("model_unknown");
    expect(error.message).toBe("the model request failed with status 404");
  });

  it("reads a 429 as a spent quota only for the codes and the type the guide gives for one", async () => {
    for (const code of [
      "insufficient_quota",
      "credit_balance_exhausted",
      "organization_spend_limit_exceeded",
      "project_spend_limit_exceeded",
      "organization_usage_limit_exceeded",
    ]) {
      const error = await failureOf(answering(429, errorBody({ type: "requests", code })));
      expect(error.failure, code).toBe("quota_spent");
      expect(error.message).toBe("the model request failed with status 429");
    }
    const byType = await failureOf(
      answering(429, errorBody({ type: "insufficient_quota", code: null })),
    );
    expect(byType.failure).toBe("quota_spent");
  });

  it("reads any other 429 as a rate limit", async () => {
    for (const body of [
      errorBody({ type: "requests", code: "rate_limit_exceeded" }),
      errorBody({ type: "rate_limit_error", code: "slow_down" }),
      // Compared whole: a code that holds a quota word, or is one in another case, is not one.
      errorBody({ code: "insufficient_quota_soon" }),
      errorBody({ code: "INSUFFICIENT_QUOTA" }),
      errorBody({ code: ["insufficient_quota"] }),
      JSON.stringify({ code: "insufficient_quota" }),
      JSON.stringify({ error: "insufficient_quota" }),
      `${PRIVATE} not json`,
      "",
      "null",
    ]) {
      const error = await failureOf(answering(429, body));
      expect(error.failure, body).toBe("rate_limited");
    }
  });

  it("reads 500 and above as the provider down, and a 400 or another status as other", async () => {
    for (const status of [500, 502, 503, 504]) {
      expect((await failureOf(answering(status, PRIVATE))).failure).toBe("provider_down");
    }
    for (const status of [400, 409, 413, 422]) {
      const error = await failureOf(answering(status, errorBody({ code: "invalid_value" })));
      expect(error.failure).toBe("other");
      expect(error.message).toBe(`the model request failed with status ${status}`);
    }
  });

  it("reads no answer in time as timed out, and no answer at all as not completed", async () => {
    const hangs = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error(PRIVATE)));
      })) as typeof fetch;
    const timedOut: unknown = await new OpenAIModel({
      apiKey: DUMMY_KEY,
      fetch: hangs,
      timeoutMs: 20,
    })
      .respond(request)
      .catch((thrown: unknown) => thrown);
    expect(timedOut).toBeInstanceOf(ModelRequestFailed);
    expect((timedOut as ModelRequestFailed).failure).toBe("timed_out");
    expect((timedOut as ModelRequestFailed).message).toBe(
      "the model request could not be completed (timed out)",
    );

    const broken = (async () => {
      throw new Error(PRIVATE);
    }) as typeof fetch;
    const error = await failureOf(broken);
    expect(error.failure).toBe("not_completed");
    expect(error.message).toBe("the model request could not be completed");
    expect(allOf(error)).not.toContain(PRIVATE);
  });

  it("says three of the causes are the owner's, and only those", () => {
    expect(isOwnersCause("key_refused")).toBe(true);
    expect(isOwnersCause("quota_spent")).toBe(true);
    expect(isOwnersCause("model_unknown")).toBe(true);
    for (const cause of [
      "rate_limited",
      "provider_down",
      "timed_out",
      "not_completed",
      "other",
      "constructor",
      undefined,
      null,
    ]) {
      expect(isOwnersCause(cause)).toBe(false);
    }
  });
});

describe("the provider's Retry-After", () => {
  it("is kept on a 429 and a 503, as a whole number of seconds", async () => {
    const limited = await failureOf(
      answering(429, errorBody({ code: "rate_limit_exceeded" }), { "retry-after": "56" }),
    );
    expect(limited.failure).toBe("rate_limited");
    expect(limited.retryAfterSeconds).toBe(56);
    const overloaded = await failureOf(
      answering(503, errorBody({ code: "server_is_overloaded" }), { "retry-after": "1.2" }),
    );
    expect(overloaded.failure).toBe("provider_down");
    expect(overloaded.retryAfterSeconds).toBe(2);
    const spent = await failureOf(
      answering(429, errorBody({ code: "insufficient_quota" }), { "retry-after": "30" }),
    );
    expect(spent.failure).toBe("quota_spent");
    expect(spent.retryAfterSeconds).toBe(30);
  });

  it("is read as a date too, from the client's clock", async () => {
    const error = await failureOf(
      answering(503, "", { "retry-after": "Tue, 01 Dec 2026 12:01:30 GMT" }),
    );
    expect(error.retryAfterSeconds).toBe(90);
  });

  it("is not read on any other status", async () => {
    for (const status of [401, 404, 500, 502, 400]) {
      const error = await failureOf(answering(status, "", { "retry-after": "30" }));
      expect(error.retryAfterSeconds, String(status)).toBeUndefined();
    }
  });

  it("is ignored when it cannot be read as a wait from 0 seconds up", async () => {
    for (const value of [`${PRIVATE}`, "-5", "soon", "1e3", "0x10", "5 seconds", " ", "Infinity"]) {
      const error = await failureOf(
        answering(429, errorBody({ code: "rate_limit_exceeded" }), { "retry-after": value }),
      );
      expect(error.retryAfterSeconds, value).toBeUndefined();
      expect(allOf(error)).not.toContain(PRIVATE);
    }
  });

  it("is read by a function that takes seconds and the one date form, and nothing else", () => {
    expect(readRetryAfter(null, NOW)).toBeUndefined();
    expect(readRetryAfter("0", NOW)).toBe(0);
    expect(readRetryAfter(" 7 ", NOW)).toBe(7);
    expect(readRetryAfter("0.001", NOW)).toBe(1);
    expect(readRetryAfter("3600", NOW)).toBe(3600);
    expect(readRetryAfter("99999999999", NOW)).toBeUndefined();
    expect(readRetryAfter("Tue, 01 Dec 2026 12:00:10 GMT", NOW)).toBe(10);
    // A date already past is a wait of nothing.
    expect(readRetryAfter("Tue, 01 Dec 2026 11:00:00 GMT", NOW)).toBe(0);
    // Other forms Date.parse would take are not the HTTP date's.
    expect(readRetryAfter("2026-12-01T12:00:10Z", NOW)).toBeUndefined();
    expect(readRetryAfter("Tuesday, 01-Dec-26 12:00:10 GMT", NOW)).toBeUndefined();
    expect(readRetryAfter("1".repeat(41), NOW)).toBeUndefined();
  });
});

describe("what a failure carries", () => {
  it("holds nothing of the body or the headers, whatever the status", async () => {
    for (const status of [400, 401, 403, 404, 429, 500, 503]) {
      const error = await failureOf(
        answering(status, errorBody({ code: PRIVATE, type: PRIVATE, param: PRIVATE }), {
          "retry-after": "12",
          "x-request-id": PRIVATE,
          "openai-organization": PRIVATE,
        }),
      );
      expect(allOf(error), String(status)).not.toContain(PRIVATE);
      expect(Object.keys(error).sort()).toEqual(["failure", "name", "retryAfterSeconds"]);
      expect(error.cause).toBeUndefined();
    }
  });
});
