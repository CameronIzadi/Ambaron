// Telnyx's send adapter for texts to dealers (src/reaching/telnyx.ts): the one request it makes
// and how every answer maps. Nothing reaches the network: each test hands it a fetch of its own.
// Every key, number and id here is made up.

import { describe, expect, it } from "vitest";
import { DefiniteFailure } from "../src/channels/types.js";
import { DealerTextStopped, type OutgoingDealerText } from "../src/reaching/provider.js";
import { TelnyxDealerTexts, telnyxCode, withDeadline } from "../src/reaching/telnyx.js";

const API_KEY = "KEYtelnyx-test-key-that-must-not-leak";
const PROFILE = "40017f00-0000-4000-8000-00000000abcd";
const MESSAGE_ID = "4031938f-0000-4000-8000-0000000000aa";
const TEXT: OutgoingDealerText = {
  from: "+13055550101",
  to: "+13055550199",
  text: "Hi, is stock 12345 still available? Words that must not leak.",
  idempotencyKey: "a".repeat(40),
};

interface Call {
  url: string;
  init: RequestInit;
}

function answering(status: number, body: unknown, calls: Call[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
}

function sent(id = MESSAGE_ID, to = TEXT.to): unknown {
  return {
    data: {
      record_type: "message",
      id,
      to: [{ phone_number: to, status: "queued" }],
      from: { phone_number: TEXT.from },
      text: TEXT.text,
    },
  };
}

function refusal(code: string | number, title: string): unknown {
  return {
    errors: [
      {
        code,
        title,
        detail: `Messages cannot be sent from '${TEXT.from}' to '${TEXT.to}' due to ${TEXT.text}`,
      },
    ],
  };
}

function adapter(fetch: typeof globalThis.fetch, timeoutMs?: number) {
  return new TelnyxDealerTexts({
    apiKey: API_KEY,
    messagingProfileId: PROFILE,
    fetch,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

/** What a thrown error says, which must hold no key, number or word of the text. */
async function thrown(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    for (const secret of [API_KEY, TEXT.from, TEXT.to, "5550101", "5550199", "must not leak"]) {
      expect(message).not.toContain(secret);
    }
    return error as Error;
  }
  throw new Error("expected a throw");
}

describe("the request", () => {
  it("is one POST to Telnyx's messages with the key, the idempotency key and the body", async () => {
    const calls: Call[] = [];
    const result = await adapter(answering(200, sent(), calls)).send(TEXT);
    expect(result).toEqual({ providerRef: MESSAGE_ID });
    expect(calls).toHaveLength(1);
    const call = calls[0] as Call;
    expect(call.url).toBe("https://api.telnyx.com/v2/messages");
    expect(call.init.method).toBe("POST");
    expect(call.init.redirect).toBe("error");
    const headers = new Headers(call.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
    expect(headers.get("idempotency-key")).toBe(TEXT.idempotencyKey);
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(String(call.init.body))).toEqual({
      from: TEXT.from,
      to: TEXT.to,
      text: TEXT.text,
      messaging_profile_id: PROFILE,
      use_profile_webhooks: true,
    });
  });

  it("refuses before sending a number that is not +1 and ten digits, no words, or a bad key", async () => {
    const calls: Call[] = [];
    const telnyx = adapter(answering(200, sent(), calls));
    for (const bad of [
      { ...TEXT, to: "+447700900123" },
      { ...TEXT, from: "3055550101" },
      { ...TEXT, text: "   " },
      { ...TEXT, idempotencyKey: "has a space" },
      { ...TEXT, idempotencyKey: "x".repeat(256) },
    ]) {
      const error = await thrown(telnyx.send(bad));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error).not.toBeInstanceOf(DealerTextStopped);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("a 2xx", () => {
  it("is unknown without a UUID id, with our own key in its place, or another record type", async () => {
    for (const body of [
      {},
      { data: {} },
      { data: { id: "not-a-uuid" } },
      { data: { id: MESSAGE_ID, record_type: "event" } },
      "not json",
    ]) {
      const error = await thrown(adapter(answering(200, body)).send(TEXT));
      expect(error).not.toBeInstanceOf(DefiniteFailure);
      expect(error.message).toMatch(/probably went out/);
    }
    const uuidKey = "5f0e6c1a-0000-4000-8000-000000000001";
    const error = await thrown(
      adapter(answering(200, sent(uuidKey))).send({ ...TEXT, idempotencyKey: uuidKey }),
    );
    expect(error).not.toBeInstanceOf(DefiniteFailure);
  });

  it("is unknown when it names another number or carries an error beside the id", async () => {
    const other = await thrown(
      adapter(answering(200, sent(MESSAGE_ID, "+13055550111"))).send(TEXT),
    );
    expect(other).not.toBeInstanceOf(DefiniteFailure);
    const both = await thrown(
      adapter(
        answering(200, { ...(sent() as object), errors: [{ code: "10007", title: "x" }] }),
      ).send(TEXT),
    );
    expect(both).not.toBeInstanceOf(DefiniteFailure);
  });

  it("takes a replayed answer (Idempotent-Replayed) as the same message", async () => {
    const result = await adapter(answering(201, sent(MESSAGE_ID.toUpperCase()))).send(TEXT);
    expect(result.providerRef).toBe(MESSAGE_ID);
  });
});

describe("a refusal", () => {
  it("is an opt-out only for 40300 with Telnyx's STOP title, at any 4xx", async () => {
    for (const status of [400, 403, 409, 422]) {
      const error = await thrown(
        adapter(answering(status, refusal("40300", "Blocked due to STOP message"))).send(TEXT),
      );
      expect(error).toBeInstanceOf(DealerTextStopped);
      expect((error as DefiniteFailure).failureCode).toBeUndefined();
      expect(error.message).toBe(
        `Telnyx refused the text and nothing went out: HTTP ${status}, Telnyx code 40300`,
      );
    }
  });

  it("is not an opt-out for 40300 with another of the meanings Telnyx's pages give it", async () => {
    const error = await thrown(
      adapter(answering(400, refusal("40300", "Number not assigned to messaging profile"))).send(
        TEXT,
      ),
    );
    expect(error).toBeInstanceOf(DefiniteFailure);
    expect(error).not.toBeInstanceOf(DealerTextStopped);
    expect((error as DefiniteFailure).failureCode).toBe("provider_refused");
  });

  it("is definite for another 4xx in Telnyx's envelope, with the code alone", async () => {
    for (const [status, code] of [
      [400, "40310"],
      [422, "40322"],
      [422, "10027"],
      [400, 10015],
      [429, "10011"],
    ] as const) {
      const error = await thrown(
        adapter(answering(status, refusal(code, "Some title"))).send(TEXT),
      );
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error).not.toBeInstanceOf(DealerTextStopped);
      expect(error.message).toBe(
        `Telnyx refused the text and nothing went out: HTTP ${status}, Telnyx code ${Number(code)}`,
      );
      expect((error as DefiniteFailure).accountRefused).toBe(false);
    }
  });

  it("marks a refusal of the whole account for the owner", async () => {
    for (const [status, code] of [
      [401, "10009"],
      [403, "10010"],
      [400, "40314"],
    ] as const) {
      const error = await thrown(adapter(answering(status, refusal(code, "Account"))).send(TEXT));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect((error as DefiniteFailure).accountRefused).toBe(true);
    }
  });
});

describe("an unknown outcome", () => {
  it("is a 409 in progress, a 408, a 5xx, or a 4xx outside Telnyx's envelope", async () => {
    for (const [status, body] of [
      [409, refusal("10036", "Resource is being processed")],
      [409, refusal("40322", "Blocked content")],
      [408, refusal("10007", "Unexpected error")],
      [500, refusal("10007", "Unexpected error")],
      [503, refusal("10016", "Service unavailable")],
      [400, "<html>Bad gateway</html>"],
      [422, { errors: [{ title: "no code" }] }],
      [302, ""],
    ] as const) {
      const error = await thrown(adapter(answering(status, body)).send(TEXT));
      expect(error).not.toBeInstanceOf(DefiniteFailure);
      expect(error.message).toMatch(/not known whether the text went out/);
    }
  });

  it("is a transport failure, whose own words are not passed on", async () => {
    const failing = (async () => {
      throw new Error(`connect ECONNREFUSED ${TEXT.to} ${API_KEY}`);
    }) as unknown as typeof fetch;
    const error = await thrown(adapter(failing).send(TEXT));
    expect(error).not.toBeInstanceOf(DefiniteFailure);
    expect(error.message).toBe(
      "the request to Telnyx failed on the way, so it is not known whether the text went out",
    );
  });

  it("is an answer past the deadline, even from a fetch that ignores its signal", async () => {
    let signal: AbortSignal | undefined;
    const hanging = ((_input: unknown, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    }) as unknown as typeof fetch;
    const error = await thrown(adapter(hanging, 20).send(TEXT));
    expect(error.message).toBe(
      "Telnyx did not answer in time, so it is not known whether the text went out",
    );
    expect(signal?.aborted).toBe(true);
  });
});

describe("helpers", () => {
  it("reads Telnyx's code as digits or a whole number and nothing else", () => {
    expect(telnyxCode("40300")).toBe(40300);
    expect(telnyxCode(10036)).toBe(10036);
    expect(telnyxCode("4030a")).toBeUndefined();
    expect(telnyxCode("+13055550199")).toBeUndefined();
    expect(telnyxCode(1.5)).toBeUndefined();
    expect(telnyxCode(null)).toBeUndefined();
  });

  it("clears its timer when the work ends first", async () => {
    const abort = new AbortController();
    await expect(withDeadline(1000, abort, Promise.resolve(3))).resolves.toBe(3);
    expect(abort.signal.aborted).toBe(false);
  });
});
