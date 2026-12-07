import { createHmac, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WELCOME_TEXT } from "../src/account/welcome.js";
import type { ModelRequest, ModelResponse } from "../src/agent/model.js";
import { type Script, ScriptedModel, call as toolCall } from "../src/agent/models/scripted.js";
import { type Ambaron, createAmbaron } from "../src/app.js";
import { FakeMessaging } from "../src/channels/fake.js";
import {
  decodeLinqSecret,
  LINQ_FAILED_REASON,
  LINQ_MEDIA_ONLY_BODY,
  LINQ_RECONCILED_OLDEST_DAYS,
  LINQ_TOO_LONG_BODY,
  LINQ_UNREADABLE_PART_BODY,
  LinqMessaging,
  readLinqEvent,
  readLinqHealth,
  verifyLinqSignature,
} from "../src/channels/linq.js";
import { DefiniteFailure, type OutboundPart } from "../src/channels/types.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import {
  actions,
  conversations,
  customerIdentities,
  events,
  listings,
  messages,
  searches,
} from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { Vault } from "../src/secrets/vault.js";
import { freshDatabase, newPhone, replyOnce, startedBy, toolOutputs } from "./helpers.js";
import { CRV, once, searchScript } from "./search-helpers.js";

// Made up for these tests. None of them is a real key, secret or number.
const API_KEY = "linq-test-key-that-must-not-leak";
const SECRET = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;
const OTHER_SECRET = `whsec_${Buffer.alloc(32, 4).toString("base64")}`;
const OUR_NUMBER = "+15550109999";
const CHATS_URL = "https://api.linqapp.com/api/partner/v3/chats";
// Linq's id for a request, in the shape it gave on 2026-12-04 (32 hexadecimal characters).
const LINQ_TRACE = "5b1d0e2c9a7f4e3d8c6b5a4f3e2d1c0b";

let database: Database;
// Nothing in this file may reach the network. Every send goes through a fetch the test made.
const realFetch = vi.fn(() => {
  throw new Error("a test reached the real fetch");
});
beforeAll(async () => {
  database = await freshDatabase();
  vi.stubGlobal("fetch", realFetch);
});
afterEach(() => {
  expect(realFetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await database.close();
});

/**
 * The signature as Linq's documentation computes it, copied from the Node sample on its
 * webhooks page. Written apart from the code under test on purpose.
 */
function docsSignature(secret: string, msgId: string, timestamp: string, rawBody: string): string {
  const secretStr = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const keyBytes = Buffer.from(secretStr, "base64");
  const signedContent = `${msgId}.${timestamp}.${rawBody}`;
  return createHmac("sha256", keyBytes).update(signedContent).digest("base64");
}

interface Call {
  url: string;
  init: RequestInit;
  json: {
    from: string;
    to: string[];
    message: { parts: Record<string, string>[]; idempotency_key: string };
  };
}

function fakeFetch(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (input: unknown, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {}, json: JSON.parse(String(init?.body)) };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return { fn, calls };
}

/** A message id in the form Linq documents. */
const uuid = (n: number) => `69a37c7d-af4f-4b5e-af42-${String(n).padStart(12, "0")}`;

let accepted = 0;
function acceptedResponse(id?: string): Response {
  accepted += 1;
  return new Response(
    JSON.stringify({
      chat: {
        id: "chat-1",
        message: { id: id ?? uuid(accepted), delivery_status: "pending" },
      },
    }),
    { status: 201 },
  );
}

function linqError(status: number, code: number, message = "Linq said no"): Response {
  return new Response(
    JSON.stringify({
      success: false,
      error: { status, code, message, doc_url: "https://docs.linqapp.com/error/" },
      trace_id: LINQ_TRACE,
    }),
    { status },
  );
}

async function outcome(work: Promise<unknown>): Promise<{ definite: boolean; message: string }> {
  try {
    await work;
  } catch (error) {
    if (!(error instanceof Error)) {
      throw new Error("something other than an Error was thrown");
    }
    return { definite: error instanceof DefiniteFailure, message: `${error.message} ${error}` };
  }
  throw new Error("the send did not fail");
}

function adapter(fetchFn: typeof fetch, timeoutMs?: number): LinqMessaging {
  return new LinqMessaging({
    apiKey: API_KEY,
    fromNumber: OUR_NUMBER,
    fetch: fetchFn,
    ...(timeoutMs ? { timeoutMs } : {}),
  });
}

const hello = { to: "+15550101234", channel: "imessage" as const, body: "Hello" };

describe("the Linq adapter", () => {
  it("sends one request to /v3/chats with the key inside the message", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse(uuid(901)));
    const sent = await adapter(fn).send(
      { ...hello, media: [{ url: "https://cdn.test/a.jpg" }, { url: "https://cdn.test/b.png" }] },
      "action-key-1",
    );
    expect(sent).toEqual({ providerRef: uuid(901) });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(CHATS_URL);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.redirect).toBe("error");
    expect(calls[0]?.init.headers).toEqual({
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    });
    expect(calls[0]?.json).toEqual({
      from: OUR_NUMBER,
      to: ["+15550101234"],
      message: {
        parts: [
          { type: "text", value: "Hello" },
          { type: "media", url: "https://cdn.test/a.jpg" },
          { type: "media", url: "https://cdn.test/b.png" },
        ],
        idempotency_key: "action-key-1",
      },
    });
  });

  it("uses the base address it was given", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const linq = new LinqMessaging({
      apiKey: API_KEY,
      fromNumber: OUR_NUMBER,
      baseUrl: "https://linq.test/partner/",
      fetch: fn,
    });
    await linq.send(hello, "k");
    expect(calls[0]?.url).toBe("https://linq.test/partner/v3/chats");
  });

  it("takes any 2xx with a message id as accepted", async () => {
    for (const status of [200, 201, 202]) {
      const { fn } = fakeFetch(
        () => new Response(JSON.stringify({ chat: { message: { id: uuid(status) } } }), { status }),
      );
      expect(await adapter(fn).send(hello, "k")).toEqual({ providerRef: uuid(status) });
    }
  });

  it.each([
    ["a body that is not JSON", "<html>ok</html>"],
    ["an empty body", ""],
    ["JSON with no message id", JSON.stringify({ chat: { id: "chat-1" } })],
    ["an empty message id", JSON.stringify({ chat: { message: { id: "" } } })],
    ["a message id that is not a string", JSON.stringify({ chat: { message: { id: 7 } } })],
    ["the id in another place", JSON.stringify({ message: { id: uuid(1) } })],
    [
      "an id that is not a UUID",
      JSON.stringify({
        chat: { message: { id: "NOT_AN_ID_abcdefghijklmnopqrstuvwxyz0123456789" } },
      }),
    ],
    [
      "a UUID with more after it",
      JSON.stringify({ chat: { message: { id: `${uuid(1)}NOT_AN_ID` } } }),
    ],
    [
      "a UUID after a line break",
      JSON.stringify({ chat: { message: { id: `NOT_AN_ID\n${uuid(1)}` } } }),
    ],
  ])("calls a 2xx with %s unknown", async (_name, body) => {
    const { fn, calls } = fakeFetch(() => new Response(body, { status: 201 }));
    const result = await outcome(adapter(fn).send(hello, "k"));
    expect(result.definite).toBe(false);
    expect(result.message).not.toContain("NOT_AN_ID");
    expect(calls).toHaveLength(1);
  });

  // Every pair Linq's error pages give for a send that was turned down before queueing.
  it.each([
    [400, 1001],
    [400, 1002],
    [400, 1003],
    [400, 1004],
    [400, 1005],
    [400, 5004],
    [400, 5005],
    [400, 5006],
    [400, 5007],
    [401, 2004],
    [403, 2005],
    [403, 2006],
    [403, 2008],
    [403, 2011],
    [403, 2024],
    [403, 2026],
    [403, 2027],
    [403, 2032],
    [403, 2033],
    [429, 1007],
  ])("calls HTTP %i with Linq's whole error body and code %i a refusal", async (status, code) => {
    const { fn, calls } = fakeFetch(() => linqError(status, code, "words written by Linq"));
    const result = await outcome(adapter(fn).send(hello, "k"));
    expect(result.definite).toBe(true);
    expect(result.message).toContain(`HTTP ${status}`);
    expect(result.message).toContain(`Linq code ${code}`);
    expect(result.message).not.toContain("words written by Linq");
    expect(calls).toHaveLength(1);
  });

  // Each of these has a status Linq refuses with, and still does not prove a refusal.
  const complete = (inner: number, code: unknown) =>
    JSON.stringify({ success: false, error: { status: inner, code, message: "m", doc_url: "d" } });
  it.each([
    [
      "403 with a code and nothing else",
      403,
      JSON.stringify({ success: false, error: { code: 4006 } }),
    ],
    [
      "400 that says 504 inside and that the message may still go out",
      400,
      JSON.stringify({
        success: false,
        error: { status: 504, code: 4006, message: "Message may still go out" },
      }),
    ],
    ["403 with delivery code 4008", 403, complete(403, 4008)],
    ["400 with code 2009, which Linq gives only with 409", 400, complete(400, 2009)],
    ["403 with code 2999, which Linq does not document", 403, complete(403, 2999)],
    ["403 with code 1005, which belongs to 400", 403, complete(403, 1005)],
    ["400 with code 2024, which belongs to 403", 400, complete(400, 2024)],
    ["401 with code 1007, which belongs to 429", 401, complete(401, 1007)],
    ["422 with code 1003, which Linq's page gives with 400", 422, complete(422, 1003)],
    ["422 with code 4005, which arrives later", 422, complete(422, 4005)],
    [
      "403 with no doc address",
      403,
      JSON.stringify({ success: false, error: { status: 403, code: 2024, message: "m" } }),
    ],
    ["403 with server code 3001", 403, complete(403, 3001)],
    ["403 with a code below Linq's ranges", 403, complete(403, 999)],
    ["403 with a code that is not whole", 403, complete(403, 2024.5)],
    ["403 with the code as text", 403, complete(403, "2024")],
    ["403 that says 401 inside", 403, complete(401, 2024)],
    [
      "403 with no message",
      403,
      JSON.stringify({ success: false, error: { status: 403, code: 2024, doc_url: "d" } }),
    ],
    [
      "403 with success not false",
      403,
      JSON.stringify({
        success: true,
        error: { status: 403, code: 2024, message: "m", doc_url: "d" },
      }),
    ],
  ])("calls HTTP %s unknown", async (_name, status, body) => {
    const { fn, calls } = fakeFetch(() => new Response(body, { status }));
    const result = await outcome(adapter(fn).send(hello, "k"));
    expect(result.definite).toBe(false);
    expect(result.message).toContain(`HTTP ${status}`);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["success false", { success: false, chat: { message: { id: uuid(1) } } }],
    ["an error object", { error: { code: 4006 }, chat: { message: { id: uuid(1) } } }],
    ["an error that is only text", { error: "failed", chat: { message: { id: uuid(1) } } }],
  ])("calls a 2xx that carries a message id and %s unknown", async (_name, body) => {
    const { fn, calls } = fakeFetch(() => new Response(JSON.stringify(body), { status: 201 }));
    expect((await outcome(adapter(fn).send(hello, "k"))).definite).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("takes a 2xx whose error field is null as accepted", async () => {
    const { fn } = fakeFetch(
      () =>
        new Response(
          JSON.stringify({ success: true, error: null, chat: { message: { id: uuid(2) } } }),
          { status: 201 },
        ),
    );
    expect(await adapter(fn).send(hello, "k")).toEqual({ providerRef: uuid(2) });
  });

  it.each([400, 401, 403, 422, 429])(
    "calls HTTP %i without Linq's error body unknown, because it is not clear who answered",
    async (status) => {
      const bodies = [
        "<html>Blocked by the proxy</html>",
        "",
        JSON.stringify({ error: "denied" }),
        JSON.stringify({ success: true, error: { code: 2024 } }),
        JSON.stringify({ success: false, error: { code: "2024" } }),
        JSON.stringify({ success: false }),
        "null",
      ];
      for (const body of bodies) {
        const { fn, calls } = fakeFetch(() => new Response(body, { status }));
        const result = await outcome(adapter(fn).send(hello, "k"));
        expect(result.definite).toBe(false);
        expect(calls).toHaveLength(1);
      }
    },
  );

  it.each([
    [404, 2001],
    [408, 3005],
    [409, 2009],
    [402, 1001],
    [410, 1001],
    [500, 3001],
    [502, 3001],
    [503, 4004],
    [504, 3005],
  ])("calls HTTP %i unknown even with Linq's error body", async (status, code) => {
    const { fn, calls } = fakeFetch(() => linqError(status, code));
    const result = await outcome(adapter(fn).send(hello, "k"));
    expect(result.definite).toBe(false);
    expect(result.message).toContain(`HTTP ${status}`);
    expect(calls).toHaveLength(1);
  });

  it("calls a 5xx, a redirect and a 1xx with no readable body unknown", async () => {
    const answers: (() => Response)[] = [
      () => new Response("Bad Gateway", { status: 502 }),
      () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.test/" } }),
      () => new Response(null, { status: 304 }),
      // A Response cannot be built with a 1xx status, so this one is a bare stand-in.
      () => ({ status: 101, text: async () => "" }) as Response,
    ];
    for (const answer of answers) {
      const { fn, calls } = fakeFetch(answer);
      const result = await outcome(adapter(fn).send(hello, "k"));
      expect(result.definite).toBe(false);
      expect(calls).toHaveLength(1);
    }
  });

  it("calls a request that failed on the way unknown, and does not try again", async () => {
    const failures = [
      new TypeError("fetch failed"),
      new DOMException("The operation was aborted.", "AbortError"),
      new TypeError(`redirect mode is set to error, Bearer ${API_KEY}`),
    ];
    for (const failure of failures) {
      const { fn, calls } = fakeFetch(() => {
        throw failure;
      });
      const result = await outcome(adapter(fn).send(hello, "k"));
      expect(result.definite).toBe(false);
      expect(result.message).not.toContain(API_KEY);
      expect(calls).toHaveLength(1);
    }
  });

  it("calls a reply whose body cannot be read unknown", async () => {
    const { fn, calls } = fakeFetch(
      () =>
        ({
          status: 201,
          text: async () => {
            throw new Error("the connection dropped");
          },
        }) as unknown as Response,
    );
    expect((await outcome(adapter(fn).send(hello, "k"))).definite).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("stops waiting at its timeout, aborts the request and calls it unknown", async () => {
    let signal: AbortSignal | undefined;
    const { fn, calls } = fakeFetch(
      (call) =>
        new Promise<Response>((_, reject) => {
          signal = call.init.signal ?? undefined;
          signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const result = await outcome(adapter(fn, 30).send(hello, "k"));
    expect(result.definite).toBe(false);
    expect(result.message).toContain("did not answer in time");
    expect(signal?.aborted).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("stops waiting at its timeout even when the transport ignores the abort", async () => {
    const never = fakeFetch(() => new Promise<Response>(() => {}));
    expect((await outcome(adapter(never.fn, 30).send(hello, "k"))).definite).toBe(false);
    expect(never.calls).toHaveLength(1);

    const stalledBody = fakeFetch(
      () => ({ status: 201, text: () => new Promise<string>(() => {}) }) as unknown as Response,
    );
    const result = await outcome(adapter(stalledBody.fn, 30).send(hello, "k"));
    expect(result.definite).toBe(false);
    expect(result.message).toContain("did not answer in time");
    expect(stalledBody.calls).toHaveLength(1);
  });

  it("never repeats what Linq wrote, the text that was sent or the API key in an error", async () => {
    const note = "a private note";
    // Linq's answer repeats the request: its text, its key and the header.
    const echo = (call: Call) =>
      `could not send "${call.json.message.parts[0]?.value}" with key ${call.json.message.idempotency_key}, header Authorization: Bearer ${API_KEY}`;
    for (const status of [403, 503]) {
      const { fn } = fakeFetch((call) => {
        expect(echo(call)).toContain(note);
        return linqError(status, 2005, echo(call));
      });
      const result = await outcome(adapter(fn).send({ ...hello, body: note }, "the-action-key"));
      expect(result.definite).toBe(status === 403);
      expect(result.message).toContain("Linq code 2005");
      expect(result.message).not.toContain(API_KEY);
      expect(result.message).not.toContain(note);
      expect(result.message).not.toContain("the-action-key");
      expect(result.message).not.toContain("could not send");
    }
    const { fn } = fakeFetch(
      () => new Response(`<html>${API_KEY} ${note}</html>`, { status: 403 }),
    );
    const result = await outcome(adapter(fn).send({ ...hello, body: note }, "k"));
    expect(result.message).not.toContain(API_KEY);
    expect(result.message).not.toContain(note);
  });

  describe("Linq's trace id of a refused request", () => {
    // In the form Linq's API contract shows one (a W3C trace id), made up for these tests.
    const BODY_TRACE = "2eff5df5c6f688733c007523c4d61cd9";
    const HEADER_TRACE = "8af9171a45022df2eb74ba4e4c83be0f";

    /** Linq's error body with `trace` as its trace_id (left out when undefined) and a header. */
    function refusedWith(
      status: number,
      code: number,
      trace: unknown,
      header?: string,
      message = "Linq said no",
    ): Response {
      return new Response(
        JSON.stringify({
          success: false,
          error: { status, code, message, doc_url: "https://docs.linqapp.com/error/" },
          ...(trace === undefined ? {} : { trace_id: trace }),
        }),
        { status, headers: header === undefined ? {} : { "X-Trace-ID": header } },
      );
    }

    it("is kept from the error body, before the header", async () => {
      const { fn } = fakeFetch(() => refusedWith(400, 1005, BODY_TRACE, HEADER_TRACE));
      const result = await outcome(adapter(fn).send(hello, "k"));
      expect(result.definite).toBe(true);
      expect(result.message).toContain(
        `Linq refused the text and nothing was queued: HTTP 400, Linq code 1005, Linq trace ${BODY_TRACE}`,
      );
      expect(result.message).not.toContain(HEADER_TRACE);
    });

    it("is kept from the X-Trace-ID header when the body has none that can be kept", async () => {
      for (const body of [undefined, null, 42, "not a plain id", "x".repeat(65), "trace_abc"]) {
        const { fn } = fakeFetch(() => refusedWith(400, 1005, body, HEADER_TRACE));
        const result = await outcome(adapter(fn).send(hello, "k"));
        expect(result.definite).toBe(true);
        expect(result.message).toContain(`Linq code 1005, Linq trace ${HEADER_TRACE}`);
      }
    });

    it("is dropped when neither is 32 hexadecimal characters, and the refusal stands without it", async () => {
      const malformed = [
        "has spaces in it",
        "a<b>",
        "x".repeat(65),
        "",
        "dot.ted",
        "https://linq.test/t",
        // The two examples in Linq's API contract, neither of them hexadecimal.
        "trace_abc123def456",
        "7jkk0ik0h1k133288h552078h9i16hi4",
        // One short, one long, and words of the right length.
        BODY_TRACE.slice(1),
        `${BODY_TRACE}0`,
        "plain_words_but_not_a_trace_id_x",
        `Bearer_${API_KEY}`,
        "15550101234",
      ];
      for (const body of malformed) {
        for (const header of [undefined, ...malformed]) {
          const { fn } = fakeFetch(() => refusedWith(400, 1005, body, header));
          const result = await outcome(adapter(fn).send(hello, "k"));
          expect(result.definite).toBe(true);
          expect(result.message).toContain(
            "Linq refused the text and nothing was queued: HTTP 400, Linq code 1005",
          );
          expect(result.message).not.toContain("trace");
        }
      }
    });

    it("is dropped when it is something we sent: the API key, the key or the words", async () => {
      for (const echoed of [API_KEY, API_KEY.toUpperCase(), "the-action-key", "Hello"]) {
        const { fn } = fakeFetch(() => refusedWith(400, 1005, echoed, echoed));
        const result = await outcome(adapter(fn).send(hello, "the-action-key"));
        expect(result.definite).toBe(true);
        expect(result.message).not.toContain("trace");
        expect(result.message).not.toContain(echoed);
      }
    });

    /** An adapter with its own API key, for the tests of the key's containment. */
    const keyed = (apiKey: string, fetchFn: typeof fetch) =>
      new LinqMessaging({ apiKey, fromNumber: OUR_NUMBER, fetch: fetchFn });

    it("is dropped when the API key holds it, in any case: the review's Bearer_K", async () => {
      // The review's sequence: with key K, Linq answers trace_id "Bearer_K". It is not an id's
      // shape. And where the key is itself made of hexadecimal runs, its 32-character run, in
      // either case, is never kept as an id.
      const hex = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
      for (const apiKey of [hex, `sk_live_${hex}_x`, `sk_${hex.toUpperCase()}`]) {
        for (const echoed of [`Bearer_${apiKey}`, hex, hex.toUpperCase()]) {
          const { fn } = fakeFetch(() => refusedWith(400, 1005, echoed, echoed));
          const result = await outcome(keyed(apiKey, fn).send(hello, "k"));
          expect(result.definite).toBe(true);
          expect(result.message).not.toContain("trace");
          expect(result.message.toLowerCase()).not.toContain(hex);
        }
      }
    });

    it("is dropped when it holds the API key, in any case", async () => {
      // A short key inside an id-shaped answer: the id is dropped, header and body alike.
      for (const apiKey of ["a1b2c3d4", "A1B2C3D4"]) {
        const echoed = `00000000${"a1b2c3d4"}0000000000000000`;
        const { fn } = fakeFetch(() => refusedWith(400, 1005, echoed, echoed));
        const result = await outcome(keyed(apiKey, fn).send(hello, "k"));
        expect(result.definite).toBe(true);
        expect(result.message).not.toContain("trace");
        expect(result.message).not.toContain(echoed);
      }
      // The same answer to an adapter with another key is kept, so the drop is the key's doing.
      const echoed = `00000000${"a1b2c3d4"}0000000000000000`;
      const { fn } = fakeFetch(() => refusedWith(400, 1005, echoed, echoed));
      expect((await outcome(keyed("some-other-key", fn).send(hello, "k"))).message).toContain(
        `Linq trace ${echoed}`,
      );
    });

    it("is dropped when it is an id-shaped token of the words or a photo's address", async () => {
      const token = "9d8c7b6a5f4e3d2c1b0a99887766554e";
      for (const echoed of [token, token.toUpperCase()]) {
        const words = fakeFetch(() => refusedWith(400, 1005, echoed, echoed));
        const said = await outcome(adapter(words.fn).send({ ...hello, body: `ref ${token}` }, "k"));
        expect(said.definite).toBe(true);
        expect(said.message).not.toContain("trace");
        // A photo's address with the token, refused for a code that is not the pictures', so
        // no second request is made.
        const photo = fakeFetch(() => refusedWith(400, 1001, echoed, echoed));
        const shown = await outcome(
          adapter(photo.fn).send(
            { ...hello, media: [{ url: `https://photos.test/${token}/a.jpg` }] },
            "k",
          ),
        );
        expect(shown.definite).toBe(true);
        expect(shown.message).not.toContain("trace");
      }
    });

    it("is dropped from the words-only second request when it echoes the first request's photo", async () => {
      // The review's sequence: the first request carries a photo whose address holds an
      // id-shaped token; Linq refuses its pictures; the second request, words alone, does not
      // carry the address, and its refusal names the token. It is something we sent.
      const token = "3c2b1a0f9e8d7c6b5a4f3e2d1c0b9a88";
      let tries = 0;
      const { fn, calls } = fakeFetch(() => {
        tries += 1;
        return tries === 1
          ? refusedWith(400, 1005, BODY_TRACE)
          : refusedWith(400, 1001, token, token);
      });
      const result = await outcome(
        adapter(fn).send({ ...hello, media: [{ url: `https://photos.test/${token}/a.jpg` }] }, "k"),
      );
      expect(calls).toHaveLength(2);
      expect(JSON.stringify(calls[1]?.json)).not.toContain(token);
      expect(result.definite).toBe(true);
      expect(result.message).toContain("HTTP 400, Linq code 1001");
      expect(result.message).not.toContain("trace");
      expect(result.message).not.toContain(token);
      // An id of Linq's own on the second refusal is still kept.
      tries = 0;
      const own = fakeFetch(() => {
        tries += 1;
        return tries === 1
          ? refusedWith(400, 1005, BODY_TRACE)
          : refusedWith(400, 1001, HEADER_TRACE);
      });
      const kept = await outcome(
        adapter(own.fn).send(
          { ...hello, media: [{ url: `https://photos.test/${token}/a.jpg` }] },
          "k",
        ),
      );
      expect(kept.message).toContain(`Linq code 1001, Linq trace ${HEADER_TRACE}`);
    });

    it("is read from an answer that has no headers at all, and the refusal stays definite", async () => {
      // An answer object with no headers, or whose headers cannot be read, is still Linq's
      // refusal: the header is only a second source of the id. Without the guard around the
      // header, reading it would throw and the send would be called unknown.
      const noHeaders = fakeFetch(
        () =>
          ({
            status: 400,
            text: async () =>
              JSON.stringify({
                success: false,
                error: { status: 400, code: 1005, message: "no", doc_url: "x" },
                trace_id: BODY_TRACE,
              }),
          }) as unknown as Response,
      );
      const bare = await outcome(adapter(noHeaders.fn).send(hello, "k"));
      expect(bare.definite).toBe(true);
      expect(bare.message).toContain(`Linq code 1005, Linq trace ${BODY_TRACE}`);
      const brokenHeaders = fakeFetch(
        () =>
          ({
            status: 400,
            headers: {
              get: () => {
                throw new Error("unreadable");
              },
            },
            text: async () =>
              JSON.stringify({
                success: false,
                error: { status: 400, code: 1005, message: "no", doc_url: "x" },
              }),
          }) as unknown as Response,
      );
      const broken = await outcome(adapter(brokenHeaders.fn).send(hello, "k"));
      expect(broken.definite).toBe(true);
      expect(broken.message).toContain("HTTP 400, Linq code 1005");
      expect(broken.message).not.toContain("trace");
    });

    it("keeps a code of an unclear answer only when it is four digits", async () => {
      // The review's sequence: an unknown answer whose error.code is a phone number.
      for (const code of [15550101234, 999, 10000, 1005.5, -1005, "1005"]) {
        const { fn } = fakeFetch(
          () =>
            new Response(
              JSON.stringify({ success: false, error: { status: 503, code, message: "x" } }),
              { status: 503 },
            ),
        );
        const result = await outcome(adapter(fn).send(hello, "k"));
        expect(result.definite).toBe(false);
        expect(result.message).not.toContain("Linq code");
        expect(result.message).not.toContain("15550101234");
      }
      for (const code of [1000, 9999]) {
        const { fn } = fakeFetch(
          () =>
            new Response(JSON.stringify({ success: false, error: { status: 503, code } }), {
              status: 503,
            }),
        );
        expect((await outcome(adapter(fn).send(hello, "k"))).message).toContain(
          `(Linq code ${code})`,
        );
      }
    });

    it("never brings Linq's message with it", async () => {
      const words = "Parameter validation failed for the attachment";
      const { fn } = fakeFetch(() => refusedWith(400, 1005, BODY_TRACE, HEADER_TRACE, words));
      const result = await outcome(adapter(fn).send(hello, "k"));
      expect(result.message).toContain(BODY_TRACE);
      expect(result.message).not.toContain("validation");
      expect(result.message).not.toContain("docs.linqapp.com");
    });

    it("is kept on a refusal because the buyer opted out, and on an answer that is not a clear refusal", async () => {
      const optedOut = fakeFetch(() => refusedWith(403, 2024, BODY_TRACE));
      const refused = await outcome(adapter(optedOut.fn).send(hello, "k"));
      expect(refused.definite).toBe(true);
      expect(refused.message).toContain(`Linq code 2024, Linq trace ${BODY_TRACE}`);

      const unclear = fakeFetch(() => refusedWith(503, 2005, undefined, HEADER_TRACE));
      const unknown = await outcome(adapter(unclear.fn).send(hello, "k"));
      expect(unknown.definite).toBe(false);
      expect(unknown.message).toContain(
        `HTTP 503 is not a clear refusal by Linq, so it is not known whether the text went out (Linq code 2005, Linq trace ${HEADER_TRACE})`,
      );
    });

    it("comes back with the words alone after a refusal of the pictures", async () => {
      let tries = 0;
      const { fn } = fakeFetch(() => {
        tries += 1;
        return tries === 1 ? refusedWith(400, 1005, BODY_TRACE) : acceptedResponse(uuid(77));
      });
      const sent = await adapter(fn).send(
        { ...hello, media: [{ url: "https://cdn.test/a.jpg" }] },
        "k",
      );
      expect(sent).toEqual({
        providerRef: uuid(77),
        picturesLeftOut: { status: 400, code: 1005, traceId: BODY_TRACE },
      });
      // A refusal with no trace id that can be kept leaves the field out.
      tries = 0;
      const none = fakeFetch(() => {
        tries += 1;
        return tries === 1 ? refusedWith(400, 1005, "not plain") : acceptedResponse(uuid(78));
      });
      expect(
        (await adapter(none.fn).send({ ...hello, media: [{ url: "https://cdn.test/a.jpg" }] }, "k"))
          .picturesLeftOut,
      ).toEqual({ status: 400, code: 1005 });
    });
  });

  it("refuses before sending what Linq would not take, without calling fetch", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const linq = adapter(fn);
    const media = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ url: `https://cdn.test/${index}.jpg` }));
    const refused: Promise<unknown>[] = [
      linq.send(hello, "k".repeat(256)),
      linq.send(hello, ""),
      linq.send({ ...hello, body: "" }, "k"),
      linq.send({ ...hello, body: "b".repeat(10_001) }, "k"),
      linq.send({ ...hello, media: [{ url: "http://cdn.test/a.jpg" }] }, "k"),
      linq.send({ ...hello, media: [{ url: " https://cdn.test/a.jpg" }] }, "k"),
      linq.send({ ...hello, media: media(41) }, "k"),
      linq.send({ ...hello, to: "5550101234" }, "k"),
      linq.send({ ...hello, to: "+15550101234\n" }, "k"),
      linq.send({ ...hello, to: "her@example.com" }, "k"),
    ];
    for (const work of refused) {
      expect((await outcome(work)).definite).toBe(true);
    }
    expect(calls).toHaveLength(0);

    // The largest of each that is allowed still goes.
    await linq.send({ ...hello, body: "b".repeat(10_000), media: media(40) }, "k".repeat(255));
    expect(calls).toHaveLength(1);
  });

  it("sends a text given as parts in exactly the order given, and nothing else of each part", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse(uuid(902)));
    const parts = [
      { type: "media" as const, url: "https://dealer-a.test/cr-v.jpg" },
      { type: "text" as const, value: "2022 Honda CR-V EX\n$25,480 \u00b7 31,204 miles" },
      { type: "media" as const, url: "https://dealer-b.test/rav4.jpg" },
      // One text part: Linq refuses two in a row.
      { type: "text" as const, value: "2023 Toyota RAV4 XLE\n\nTwo that fit what you asked for." },
    ];
    const sent = await adapter(fn).send(
      {
        ...hello,
        // Neither of these is sent when parts are given.
        body: "the words for the record",
        media: [{ url: "https://cdn.test/not-sent.jpg" }],
        parts: parts.map((part) => ({ ...part, extra: "not sent" })),
      },
      "alert-key-1",
    );
    expect(sent).toEqual({ providerRef: uuid(902) });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.json).toEqual({
      from: OUR_NUMBER,
      to: ["+15550101234"],
      message: { parts, idempotency_key: "alert-key-1" },
    });
  });

  it("makes the same request as before for a text without parts", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const linq = adapter(fn);
    const media = [{ url: "https://cdn.test/a.jpg" }, { url: "https://cdn.test/b.png" }];
    await linq.send({ ...hello, media }, "same-key");
    await linq.send(
      {
        ...hello,
        parts: [
          { type: "text", value: "Hello" },
          { type: "media", url: "https://cdn.test/a.jpg" },
          { type: "media", url: "https://cdn.test/b.png" },
        ],
      },
      "same-key",
    );
    await linq.send(hello, "plain-key");
    expect(calls).toHaveLength(3);
    // Byte for byte: a text without parts is its body, then each picture.
    expect(calls[1]?.init.body).toBe(calls[0]?.init.body);
    expect(calls[2]?.json).toEqual({
      from: OUR_NUMBER,
      to: ["+15550101234"],
      message: { parts: [{ type: "text", value: "Hello" }], idempotency_key: "plain-key" },
    });
  });

  it("refuses parts with no words, an empty or unknown part, a plain http address, or too much in all, before sending", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const linq = adapter(fn);
    const photo = (index: number) => ({
      type: "media" as const,
      url: `https://cdn.test/${index}.jpg`,
    });
    const words = (value: string) => ({ type: "text" as const, value });
    const refused: OutboundPart[][] = [
      [],
      [photo(1)],
      [photo(1), photo(2)],
      [photo(1), words("")],
      [words("A car"), { type: "media", url: "http://dealer.test/a.jpg" }],
      [{ type: "media", url: " https://dealer.test/a.jpg" }, words("A car")],
      [{ type: "other", value: "x" } as unknown as OutboundPart, words("A car")],
      // The length limit is over all the words, however they are split.
      [words("a".repeat(5_000)), photo(1), words("b".repeat(5_001))],
      // The count limit is over all the pictures, wherever they stand.
      [
        ...Array.from({ length: 20 }, (_, i) => photo(i)),
        words("A car"),
        ...Array.from({ length: 21 }, (_, i) => photo(i + 20)),
      ],
    ];
    for (const parts of refused) {
      expect(
        (await outcome(linq.send({ ...hello, parts }, "k"))).definite,
        JSON.stringify(parts).slice(0, 80),
      ).toBe(true);
    }
    expect(calls).toHaveLength(0);

    // The most of each that is allowed still goes: words that, joined by a blank line as a
    // picture left out joins them, are exactly 10,000 characters.
    await linq.send(
      {
        ...hello,
        parts: [
          ...Array.from({ length: 20 }, (_, i) => photo(i)),
          words("a".repeat(5_000)),
          ...Array.from({ length: 20 }, (_, i) => photo(i + 20)),
          words("b".repeat(4_998)),
        ],
      },
      "k",
    );
    expect(calls).toHaveLength(1);
  });

  it("refuses, in fixed words and before any request, parts Linq would refuse", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const linq = adapter(fn);
    const photo = (url: string) => ({ type: "media" as const, url });
    const words = (value: string) => ({ type: "text" as const, value });
    const car = photo("https://dealer.test/a.jpg");
    const cases: [OutboundPart[], string][] = [
      [[words("A car"), words("and another")], "not sent to Linq: two text parts in a row"],
      [
        [car, words("A car"), words("and another"), car],
        "not sent to Linq: two text parts in a row",
      ],
      [
        Array.from({ length: 101 }, (_, i) => words(`${i}`)),
        "not sent to Linq: more than 100 parts",
      ],
      [[car, words(" \n\t ")], "not sent to Linq: a text part is empty or only white space"],
      [[car, words("\u00a0")], "not sent to Linq: a text part is empty or only white space"],
      [
        [car, words("A car"), car, words("")],
        "not sent to Linq: a text part is empty or only white space",
      ],
      [
        [photo("https://"), words("A car")],
        "not sent to Linq: an attachment's address is not an https address with a host",
      ],
      [
        [photo("https://:443/a.jpg"), words("A car")],
        "not sent to Linq: an attachment's address is not an https address with a host",
      ],
      [
        [photo("https://exa mple.test/a.jpg"), words("A car")],
        "not sent to Linq: an attachment's address is not an https address with a host",
      ],
      [
        [photo("https://[::1/a.jpg"), words("A car")],
        "not sent to Linq: an attachment's address is not an https address with a host",
      ],
    ];
    for (const [parts, said] of cases) {
      const result = await outcome(linq.send({ ...hello, parts }, "k"));
      expect(result.definite, said).toBe(true);
      expect(result.message, JSON.stringify(parts).slice(0, 80)).toContain(said);
    }
    expect(calls).toHaveLength(0);

    // Text and pictures in turn, starting with either, still go.
    await linq.send({ ...hello, parts: [car, words("A car"), car, words("Another")] }, "k1");
    await linq.send(
      { ...hello, parts: [words("Two cars"), car, car, words("That is all.")] },
      "k2",
    );
    expect(calls).toHaveLength(2);
  });

  it("is recorded part by part by the texting stand-in", async () => {
    const fake = new FakeMessaging();
    const parts: OutboundPart[] = [
      { type: "media", url: "https://dealer-a.test/cr-v.jpg" },
      { type: "text", value: "2022 Honda CR-V EX" },
    ];
    await fake.send({ ...hello, body: "2022 Honda CR-V EX", parts }, "k1");
    await fake.send({ ...hello, media: [{ url: "https://cdn.test/a.jpg" }] }, "k2");
    // A list changed after the send does not change what was recorded.
    parts.push({ type: "text", value: "added later" });
    expect(fake.sent[0]?.message.parts).toEqual(parts.slice(0, 2));
    expect(fake.partsSent()).toEqual([
      parts.slice(0, 2),
      [
        { type: "text", value: "Hello" },
        { type: "media", url: "https://cdn.test/a.jpg" },
      ],
    ]);
    expect(fake.bodies()).toEqual(["2022 Honda CR-V EX", "Hello"]);
  });
});

describe("the Linq signature check", () => {
  // Computed once with the documentation's own Node sample, outside this repository.
  const known = {
    secret: "whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
    id: "msg_known_answer_1",
    timestamp: "1794500000",
    // An accented letter and a check mark, so the body is not one byte per character.
    body: `{"event_type":"message.sent","note":"caf${String.fromCharCode(0xe9)} ${String.fromCharCode(0x2713)}"}`,
    signature: "v1,sWQa7Jf7Pxp3z6t3lawc3Uypx6j+iIEM5X2HCUG3qyA=",
  };
  const at = (seconds: number) => new Date(seconds * 1000);
  const check = (over: Partial<Parameters<typeof verifyLinqSignature>[0]> = {}) =>
    verifyLinqSignature({
      secret: known.secret,
      id: known.id,
      timestamp: known.timestamp,
      signature: known.signature,
      body: Buffer.from(known.body, "utf8"),
      now: at(1_794_500_000),
      ...over,
    }).ok;

  it("accepts a fixed delivery whose signature was worked out by hand", () => {
    expect(Buffer.from(known.body, "utf8").length).toBeGreaterThan(known.body.length);
    expect(check()).toBe(true);
    expect(`v1,${docsSignature(known.secret, known.id, known.timestamp, known.body)}`).toBe(
      known.signature,
    );
  });

  it("refuses when any signed part differs", () => {
    expect(check({ id: "msg_known_answer_2" })).toBe(false);
    expect(check({ timestamp: "1794500001" })).toBe(false);
    expect(check({ body: Buffer.from(`${known.body} `, "utf8") })).toBe(false);
    expect(check({ body: Buffer.from(known.body, "latin1") })).toBe(false);
    expect(check({ secret: OTHER_SECRET })).toBe(false);
  });

  it("keeps to five minutes either way", () => {
    expect(check({ now: at(1_794_500_300) })).toBe(true);
    expect(check({ now: at(1_794_500_301) })).toBe(false);
    expect(check({ now: at(1_794_499_700) })).toBe(true);
    expect(check({ now: at(1_794_499_699) })).toBe(false);
    expect(check({ now: new Date(Number.NaN) })).toBe(false);
  });

  it("refuses a timestamp that is not plain digits", () => {
    for (const timestamp of [
      "",
      " 1794500000",
      "1794500000.0",
      "1.7945e9",
      "-1794500000",
      "0x6af",
    ]) {
      expect(check({ timestamp })).toBe(false);
    }
    expect(check({ timestamp: "1".repeat(13) })).toBe(false);
  });

  it("refuses missing or empty headers and a secret it cannot use, without throwing", () => {
    expect(check({ id: undefined })).toBe(false);
    expect(check({ id: "" })).toBe(false);
    expect(check({ timestamp: undefined })).toBe(false);
    expect(check({ signature: undefined })).toBe(false);
    expect(check({ signature: "" })).toBe(false);
    expect(check({ secret: "" })).toBe(false);
    expect(check({ secret: "whsec_not base64!" })).toBe(false);
  });

  it("skips entries it cannot read and looks at ten at most", () => {
    const good = known.signature;
    const raw = good.slice(3);
    expect(check({ signature: `v2,${raw}` })).toBe(false);
    expect(check({ signature: raw })).toBe(false);
    expect(check({ signature: `v1${raw}` })).toBe(false);
    expect(check({ signature: `V1,${raw}` })).toBe(false);
    expect(check({ signature: "v1,!!!!" })).toBe(false);
    expect(check({ signature: `v1,${raw.slice(0, 20)}` })).toBe(false);
    expect(check({ signature: `v1,${raw}AAAA` })).toBe(false);
    expect(check({ signature: "v1," })).toBe(false);
    expect(check({ signature: `v1,!!!! v2,${raw} v1,AAAA  ${good}` })).toBe(true);
    expect(check({ signature: `${"v1,AAAA ".repeat(9)}${good}` })).toBe(true);
    expect(check({ signature: `${"v1,AAAA ".repeat(10)}${good}` })).toBe(false);
  });

  it("reads a signing secret only in the form Linq gives it, and never repeats it", () => {
    expect(decodeLinqSecret(SECRET)).toEqual(Buffer.alloc(32, 9));
    expect(decodeLinqSecret(Buffer.alloc(16, 1).toString("base64"))).toHaveLength(16);
    const bad = [
      "",
      "whsec_",
      "whsec_c2hvcnQ=",
      "whsec_not-base64-because-of-dashes-xxxxxxxxxxxxxxxx",
      `whsec_${Buffer.alloc(32, 9).toString("base64")} `,
      `whsec_${Buffer.alloc(15, 9).toString("base64")}`,
    ];
    for (const secret of bad) {
      let message = "";
      try {
        decodeLinqSecret(secret);
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain("LINQ_WEBHOOK_SECRET");
      if (secret.length > 6) {
        expect(message).not.toContain(secret.slice(6));
      }
    }
  });
});

// ---- A chat's health, as Linq's documentation of 2026-11-30 gives it ----

const CHAT_ID = "8f392755-6865-4b18-880a-227f9d8b458f";
const healthOf = (status: unknown, updatedAt: unknown = "2026-02-05T19:52:17.000Z") => ({
  status,
  doc_url: "https://docs.linqapp.com/guides/chat-health",
  updated_at: updatedAt,
});

/** A webhook of any event type, in the 2026-02-03 layout, whose chat carries a health status. */
function chatEvent(
  eventType: string,
  chat: Record<string, unknown>,
  top: Record<string, unknown> = {},
) {
  return {
    api_version: "v3",
    webhook_version: "2026-02-03",
    event_type: eventType,
    event_id: "2915e81c-5068-4796-ace2-000000000001",
    ...top,
    data: {
      id: "89e3566e-1d13-49e5-a8ee-000000000001",
      direction: "outbound",
      chat: {
        id: CHAT_ID,
        is_group: false,
        owner_handle: { handle: OUR_NUMBER, is_me: true },
        health_status: healthOf("AT_RISK"),
        ...chat,
      },
    },
  };
}

describe("a chat's health, as Linq gives it", () => {
  it("is read whole: one of the four words exactly, and an instant with its offset", () => {
    const at = new Date("2026-02-05T19:52:17.000Z");
    expect(readLinqHealth(healthOf("HEALTHY"))).toEqual({ status: "healthy", updatedAt: at });
    expect(readLinqHealth(healthOf("AT_RISK"))).toEqual({ status: "at_risk", updatedAt: at });
    expect(readLinqHealth(healthOf("CRITICAL"))).toEqual({ status: "critical", updatedAt: at });
    expect(readLinqHealth(healthOf("OPTED_OUT"))).toEqual({ status: "opted_out", updatedAt: at });
    expect(readLinqHealth(healthOf("HEALTHY", "2026-02-05T14:52:17-05:00"))).toEqual({
      status: "healthy",
      updatedAt: at,
    });
    expect(readLinqHealth(healthOf("HEALTHY", "2026-02-05T19:52:17Z"))?.updatedAt).toEqual(at);
    // A date that exists only in a leap year is read in one.
    expect(readLinqHealth(healthOf("HEALTHY", "2028-02-29T12:00:00Z"))?.updatedAt).toEqual(
      new Date("2028-02-29T12:00:00.000Z"),
    );
  });

  it.each([
    ["a status in another case", healthOf("at_risk")],
    ["a status Linq does not document", healthOf("PAUSED")],
    ["a word every object has", healthOf("toString")],
    ["a status that is not a string", healthOf(2)],
    ["no status", { updated_at: "2026-02-05T19:52:17.000Z" }],
    ["no time", { status: "HEALTHY" }],
    ["a time that is not a string", healthOf("HEALTHY", 1_770_321_137_000)],
    ["a time with no offset", healthOf("HEALTHY", "2026-02-05T19:52:17")],
    ["a date alone", healthOf("HEALTHY", "2026-02-05")],
    ["a time that is no date", healthOf("HEALTHY", "2026-13-45T99:99:99Z")],
    // The runtime itself reads these as 2 March, the next day's midnight and 1 March.
    ["a day the month does not have", healthOf("HEALTHY", "2026-02-30T00:00:00Z")],
    ["the hour 24", healthOf("HEALTHY", "2026-02-05T24:00:00Z")],
    ["29 February in a year that has none", healthOf("HEALTHY", "2026-02-29T12:00:00.000Z")],
    ["an offset that is no offset", healthOf("HEALTHY", "2026-02-05T19:52:17+24:00")],
    ["words for a time", healthOf("HEALTHY", "yesterday")],
    ["null", null],
    ["a list", ["HEALTHY"]],
  ])("is no reading at all for %s", (_name, raw) => {
    expect(readLinqHealth(raw)).toBeUndefined();
  });

  it("comes with every webhook of the layout whose chat is one-to-one on our line, whatever its type", () => {
    const options = { ourNumber: OUR_NUMBER, now: new Date() };
    for (const type of ["message.sent", "message.delivered", "message.read", "message.edited"]) {
      const read = readLinqEvent(chatEvent(type, {}), options);
      expect(read.kind, type).toBe("ignored");
      expect(read.health, type).toEqual({
        chatId: CHAT_ID,
        status: "at_risk",
        updatedAt: new Date("2026-02-05T19:52:17.000Z"),
      });
    }
    // The chat's id is kept lower-cased, as the conversation stores it.
    expect(
      readLinqEvent(chatEvent("message.sent", { id: CHAT_ID.toUpperCase() }), options).health
        ?.chatId,
    ).toBe(CHAT_ID);
    // A chat that names no line is taken: message.sent and the others may leave it out.
    expect(
      readLinqEvent(chatEvent("message.sent", { owner_handle: undefined }), options).health,
    ).toBeDefined();
  });

  it.each([
    ["a group chat", chatEvent("message.sent", { is_group: true })],
    [
      "a chat that does not say whether it is a group",
      chatEvent("message.sent", { is_group: null }),
    ],
    ["a chat with no id", chatEvent("message.sent", { id: undefined })],
    ["a chat whose id is not a UUID", chatEvent("message.sent", { id: "chat-1" })],
    [
      "a chat on another line",
      chatEvent("message.sent", { owner_handle: { handle: "+15550108888" } }),
    ],
    ["an unreadable status", chatEvent("message.sent", { health_status: healthOf("AT_RISK", "") })],
    ["no status", chatEvent("message.sent", { health_status: undefined })],
    ["another layout", chatEvent("message.sent", {}, { webhook_version: "2025-01-01" })],
  ])("is not taken from %s", (_name, payload) => {
    expect(
      readLinqEvent(payload, { ourNumber: OUR_NUMBER, now: new Date() }).health,
    ).toBeUndefined();
  });

  it("leaves what the delivery is otherwise read as unchanged", () => {
    const clock = new ManualClock();
    const withHealth = received(clock, {
      chat: {
        id: CHAT_ID,
        is_group: false,
        owner_handle: { handle: OUR_NUMBER, is_me: true },
        health_status: healthOf("CRITICAL"),
      },
    });
    const read = readLinqEvent(withHealth, { ourNumber: OUR_NUMBER, now: clock.now() });
    expect(read.kind).toBe("message");
    expect(read.health?.status).toBe("critical");
    // A message.failed carries none, by Linq's documentation, and is read as it always was.
    const failed = readLinqEvent(
      { event_type: "message.failed", data: { message_id: uuid(3), code: 4005 } },
      { ourNumber: OUR_NUMBER, now: clock.now() },
    );
    expect(failed).toEqual({
      kind: "ignored",
      reason: LINQ_FAILED_REASON,
      failed: { messageId: uuid(3), code: 4005 },
      // A failure that is final settles the text, whose pictures are then deleted at Linq.
      settled: uuid(3),
    });
  });

  it("is given by the stand-in in every send's result once a test sets it", async () => {
    const fake = new FakeMessaging();
    const at = new Date("2026-11-30T15:00:00.000Z");
    expect(await fake.send(hello, "k1")).not.toHaveProperty("chatHealth");
    fake.setChatHealth(hello.to, "critical", at);
    expect((await fake.send(hello, "k2")).chatHealth).toEqual({
      status: "critical",
      updatedAt: at,
    });
    expect((await fake.send({ ...hello, to: "+15550104321" }, "k3")).chatHealth).toBeUndefined();
    // A rule of the test's own wins, and is read after the text is counted as sent: this is
    // the third text to the number.
    fake.chatHealthFor = (to) =>
      fake.sent.filter((entry) => entry.message.to === to).length >= 3
        ? { status: "at_risk", updatedAt: at }
        : undefined;
    expect((await fake.send(hello, "k4")).chatHealth?.status).toBe("at_risk");
  });

  it("comes back from a send when Linq's answer carries it, and never fails a send", async () => {
    const answer = (health: unknown) =>
      fakeFetch(
        () =>
          new Response(
            JSON.stringify({
              chat: { id: CHAT_ID, health_status: health, message: { id: uuid(41) } },
            }),
            { status: 201 },
          ),
      );
    expect(await adapter(answer(healthOf("AT_RISK")).fn).send(hello, "k")).toEqual({
      providerRef: uuid(41),
      chatHealth: { status: "at_risk", updatedAt: new Date("2026-02-05T19:52:17.000Z") },
    });
    for (const unreadable of [healthOf("SLEEPY"), healthOf("HEALTHY", "soon"), "HEALTHY", null]) {
      expect(await adapter(answer(unreadable).fn).send(hello, "k")).toEqual({
        providerRef: uuid(41),
      });
    }
    // And on the second request, the words alone, after Linq refused the pictures.
    let tries = 0;
    const { fn } = fakeFetch(() => {
      tries += 1;
      return tries === 1
        ? linqError(400, 1005)
        : new Response(
            JSON.stringify({
              chat: { id: CHAT_ID, health_status: healthOf("HEALTHY"), message: { id: uuid(42) } },
            }),
            { status: 201 },
          );
    });
    expect(
      await adapter(fn).send({ ...hello, media: [{ url: "https://cdn.test/a.jpg" }] }, "k"),
    ).toEqual({
      providerRef: uuid(42),
      picturesLeftOut: { status: 400, code: 1005, traceId: LINQ_TRACE },
      chatHealth: { status: "healthy", updatedAt: new Date("2026-02-05T19:52:17.000Z") },
    });
  });
});

// ---- The route and the whole app ----

const linqEnv = {
  AMBARON_ENV: "development",
  PUBLIC_BASE_URL: "https://ambaron.test",
  // These tests make their customer by the buyer's first text. The rule that asks for a sign-up
  // is tested on its own, in test/signup-texting.test.ts.
  SIGNUP_REQUIRED: "off",
  LINQ_API_KEY: API_KEY,
  LINQ_WEBHOOK_SECRET: SECRET,
  LINQ_FROM_NUMBER: OUR_NUMBER,
  // These tests are of a picture handed to Linq by its address, which Linq fetches. Uploading
  // the bytes, the default with Linq's settings, is tested in test/photo-upload-app.test.ts.
  PHOTO_DELIVERY: "link",
} as NodeJS.ProcessEnv;

function linqApp(fetchFn: typeof fetch, reply: string | Script = "Got it.") {
  const clock = new ManualClock();
  // The payment tool is offered, so that a run can ask for the buyer's tap through Linq.
  const ambaron = createAmbaron(loadConfig({ ...linqEnv, PAY_ON_BEHALF: "stand-in" }), {
    mayTextFor: async () => true,
    database,
    model: new ScriptedModel(typeof reply === "string" ? replyOnce(reply) : reply),
    clock,
    vault: Vault.ephemeral(),
    fetch: fetchFn,
    // Some scripts here say nothing to a text on purpose, which a real model does not.
    nothingSaidLine: false,
  });
  return { ambaron, clock };
}

let counter = 0;
/** A message.received payload in the 2026-02-03 layout, after the example in Linq's docs. */
function received(
  clock: ManualClock,
  data: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) {
  counter += 1;
  const tail = String(counter).padStart(12, "0");
  return {
    api_version: "v3",
    webhook_version: "2026-02-03",
    event_type: "message.received",
    event_id: `2915e81c-5068-4796-ace2-${tail}`,
    created_at: clock.now().toISOString(),
    trace_id: "8af9171a45022df2eb74ba4e4c83be0f",
    partner_id: "partner-1",
    ...top,
    data: {
      chat: {
        id: "8f392755-6865-4b18-880a-227f9d8b458f",
        is_group: false,
        owner_handle: { handle: OUR_NUMBER, is_me: true, service: "iMessage", status: "active" },
      },
      id: `89e3566e-1d13-49e5-a8ee-${tail}`,
      direction: "inbound",
      sender_handle: { handle: newPhone(), is_me: false, service: "iMessage", status: "active" },
      parts: [{ type: "text", value: "Hello!" }],
      effect: null,
      reply_to: null,
      sent_at: clock.now().toISOString(),
      delivered_at: null,
      read_at: null,
      service: "iMessage",
      ...data,
    },
  };
}
type Payload = ReturnType<typeof received>;
const messageId = (payload: Payload) => String(payload.data.id);
const sender = (payload: Payload) => (payload.data.sender_handle as { handle: string }).handle;

interface Delivery {
  secret?: string;
  /** Seconds added to the clock's time for the timestamp header. */
  skew?: number;
  /** Replaces or removes headers after signing. */
  headers?: Record<string, string | undefined>;
  /** What is sent in place of the signed body. */
  sendBody?: string;
}

async function deliver(
  app: { ambaron: Ambaron; clock: ManualClock },
  payload: unknown,
  options: Delivery = {},
): Promise<Response> {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  const id = `delivery-${++counter}`;
  const timestamp = String(Math.floor(app.clock.now().getTime() / 1000) + (options.skew ?? 0));
  const headers: Record<string, string> = { "content-type": "application/json" };
  const signed: Record<string, string | undefined> = {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${docsSignature(options.secret ?? SECRET, id, timestamp, raw)}`,
    ...options.headers,
  };
  for (const [name, value] of Object.entries(signed)) {
    if (value !== undefined) {
      headers[name] = value;
    }
  }
  return app.ambaron.http.request("/webhooks/linq", {
    method: "POST",
    headers,
    body: options.sendBody ?? raw,
  });
}

async function stored(ambaron: Ambaron, id: string) {
  return systemRun(ambaron.db, (tx) =>
    tx
      .select()
      .from(events)
      .where(eq(events.dedupeKey, `message.received:linq:${id}`)),
  );
}

async function textActions(ambaron: Ambaron, phone: string) {
  const [identity] = await systemRun(ambaron.db, (tx) =>
    tx
      .select({ customerId: customerIdentities.customerId })
      .from(customerIdentities)
      .where(eq(customerIdentities.value, phone))
      .limit(1),
  );
  if (!identity) {
    throw new Error(`no customer has the number ${phone}`);
  }
  return customerScope(ambaron.db, identity.customerId).run((tx) =>
    tx.select().from(actions).where(eq(actions.kind, "message.send")),
  );
}

describe("the Linq webhook", () => {
  it("stores a signed message once, under the message's id, and drops a repeat", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const payload = received(app.clock);

    const first = await deliver(app, payload);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ status: "accepted" });
    const rows = await stored(app.ambaron, messageId(payload));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.source).toBe("linq");
    expect(rows[0]?.trust).toBe("customer");
    expect(rows[0]?.payload).toEqual({
      type: "message.received",
      source: "linq",
      externalId: messageId(payload),
      channel: "imessage",
      from: sender(payload),
      body: "Hello!",
      // Linq's id for the chat, kept for sharing the contact card into it.
      chatId: "8f392755-6865-4b18-880a-227f9d8b458f",
      // When Linq says the buyer sent it (`sent_at`), kept on a live text too.
      sentAt: String(payload.data.sent_at),
    });

    // Linq's own retry: the same body under new headers.
    const again = await deliver(app, payload);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ status: "duplicate" });

    // A manual replay: a new event id and signature for the same message.
    const replay = await deliver(app, {
      ...payload,
      event_id: "11111111-2222-4333-8444-555555555555",
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ status: "duplicate" });
    expect(await stored(app.ambaron, messageId(payload))).toHaveLength(1);
  });

  it("turns away anything it cannot verify, with one fixed answer, before the router", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const reached = vi.spyOn(app.ambaron.router, "ingestExternal");
    const payload = received(app.clock);
    const raw = JSON.stringify(payload);
    const legacyHex = createHmac("sha256", decodeLinqSecret(SECRET)).update(raw).digest("hex");
    const stamp = String(Math.floor(app.clock.now().getTime() / 1000));
    const validElsewhere = docsSignature(SECRET, "another-id", stamp, raw);

    const attempts: Delivery[] = [
      { secret: OTHER_SECRET },
      { sendBody: raw.replace("Hello!", "Hello?") },
      { sendBody: `${raw} ` },
      { skew: -301 },
      { skew: 301 },
      { skew: 86_400 },
      { headers: { "webhook-id": undefined } },
      { headers: { "webhook-timestamp": undefined } },
      { headers: { "webhook-signature": undefined } },
      { headers: { "webhook-id": "" } },
      { headers: { "webhook-id": "some-other-delivery" } },
      { headers: { "webhook-signature": `v2,${validElsewhere}` } },
      { headers: { "webhook-signature": `v1,${validElsewhere}` } },
      { headers: { "webhook-signature": "v1,not*base64" } },
      { headers: { "webhook-signature": `v1,${legacyHex}` } },
      { headers: { "webhook-signature": `sha256=${legacyHex}` } },
      {
        headers: {
          "webhook-id": undefined,
          "webhook-timestamp": undefined,
          "webhook-signature": undefined,
          "X-Webhook-Timestamp": stamp,
          "X-Webhook-Signature": createHmac("sha256", decodeLinqSecret(SECRET))
            .update(`${stamp}.${raw}`)
            .digest("hex"),
        },
      },
    ];
    for (const attempt of attempts) {
      const response = await deliver(app, payload, attempt);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    expect(reached).not.toHaveBeenCalled();
    expect(await stored(app.ambaron, messageId(payload))).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("accepts a timestamp just inside five minutes, and one good signature among several", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    for (const skew of [-299, 299]) {
      const payload = received(app.clock);
      const response = await deliver(app, payload, { skew });
      expect(await response.json()).toEqual({ status: "accepted" });
    }

    const payload = received(app.clock);
    const raw = JSON.stringify(payload);
    const stamp = String(Math.floor(app.clock.now().getTime() / 1000));
    const good = docsSignature(SECRET, "rotating", stamp, raw);
    const stale = docsSignature(OTHER_SECRET, "rotating", stamp, raw);
    const response = await deliver(app, payload, {
      headers: { "webhook-id": "rotating", "webhook-signature": `v1,${stale} v2,abc v1,${good}` },
    });
    expect(await response.json()).toEqual({ status: "accepted" });
  });

  it("refuses a body over 1 MB, and a signed body that is not JSON", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const reached = vi.spyOn(app.ambaron.router, "ingestExternal");

    const huge = JSON.stringify({ event_type: "message.sent", filler: "x".repeat(1024 * 1024) });
    expect((await deliver(app, huge)).status).toBe(413);
    // The same body under a Content-Length header that understates it.
    const understated = await deliver(app, huge, { headers: { "content-length": "10" } });
    expect(understated.status).toBe(413);

    const notJson = await deliver(app, "this is not JSON");
    expect(notJson.status).toBe(400);
    expect(reached).not.toHaveBeenCalled();
  });

  it("acknowledges what is not a text from a customer, and stores nothing", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const reached = vi.spyOn(app.ambaron.router, "ingestExternal");
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { clock } = app;
    const ours = { handle: OUR_NUMBER, is_me: true };

    const notForUs: Payload[] = [
      received(clock, {}, { event_type: "message.sent" }),
      received(clock, {}, { event_type: "message.delivered" }),
      received(clock, {}, { event_type: "chat.created" }),
      received(clock, { direction: "outbound", sender_handle: ours }),
      received(clock, { sender_handle: { handle: newPhone(), is_me: true } }),
      received(clock, { chat: { id: "c", is_group: true, owner_handle: ours } }),
      received(clock, {
        chat: { id: "c", is_group: false, owner_handle: { handle: "+15550108888" } },
      }),
      received(clock, { sender_handle: { handle: "her@example.com", is_me: false } }),
      received(clock, { sender_handle: { handle: "12345", is_me: false } }),
      received(clock, { parts: [] }),
      received(clock, { parts: [{ type: "text", value: "" }] }),
      // Known to be a group, or known to be another line, whatever else is missing.
      received(clock, { chat: { id: "c", is_group: true, owner_handle: null } }),
      received(clock, {
        chat: { id: "c", is_group: null, owner_handle: { handle: "+15550108888" } },
      }),
    ];
    for (const payload of notForUs) {
      const response = await deliver(app, payload);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ignored" });
      expect(await stored(app.ambaron, messageId(payload))).toHaveLength(0);
    }
    expect(warned).not.toHaveBeenCalled();

    const failed = await deliver(app, {
      webhook_version: "2026-02-03",
      event_type: "message.failed",
      event_id: "evt-failed",
      data: {
        chat_id: "chat-1",
        message_id: "69a37c7d-af4f-4b5e-af42-e28e98ce873a",
        code: 4001,
        reason: "Message send failed for +15550101234",
      },
    });
    expect(await failed.json()).toEqual({ status: "ignored" });
    expect(warned.mock.calls).toEqual([
      ["linq: message.failed for message 69a37c7d-af4f-4b5e-af42-e28e98ce873a, code 4001"],
    ]);

    // One whose id could forge a log line is acknowledged and not printed.
    warned.mockClear();
    const forged = await deliver(app, {
      event_type: "message.failed",
      data: { message_id: "x\nlinq: all is well", code: 4001 },
    });
    expect(await forged.json()).toEqual({ status: "ignored" });
    expect(warned).not.toHaveBeenCalled();

    expect(reached).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("reads a late-recovered message sent inside the 15 minutes as a live one", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const recent = new Date(app.clock.now().getTime() - 14 * 60_000).toISOString();
    const payload = received(app.clock, {
      reconciled_at: app.clock.now().toISOString(),
      sent_at: recent,
    });
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });
    const [row] = await stored(app.ambaron, messageId(payload));
    expect(row?.payload).not.toHaveProperty("late");
    // Live, and still carrying the time Linq says it was sent, which a gate reads in place of the
    // arrival (src/account/google-connect.ts).
    expect(row?.payload).toMatchObject({ sentAt: recent });
  });

  it("keeps a message recovered late, of any age, and marks it late with the time it was sent", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const { clock } = app;
    const options = { ourNumber: OUR_NUMBER, now: clock.now() };
    const reconciled = clock.now().toISOString();
    const minutesAgo = (minutes: number) => new Date(clock.now().getTime() - minutes * 60_000);

    const anHourAgo = minutesAgo(60);
    const hour = readLinqEvent(
      received(clock, { reconciled_at: reconciled, sent_at: anHourAgo.toISOString() }),
      options,
    );
    expect(hour.kind).toBe("message");
    expect(hour.kind === "message" && hour.event).toMatchObject({
      late: true,
      sentAt: anHourAgo.toISOString(),
    });
    // Linq's time with an offset is carried as the same instant in UTC.
    const twoHoursAgo = minutesAgo(120);
    const withOffset = new Date(twoHoursAgo.getTime() - 5 * 3_600_000)
      .toISOString()
      .replace("Z", "-05:00");
    const offset = readLinqEvent(
      received(clock, { reconciled_at: reconciled, sent_at: withOffset }),
      options,
    );
    expect(offset.kind === "message" && offset.event).toMatchObject({
      late: true,
      sentAt: twoHoursAgo.toISOString(),
    });
    // A time that cannot be read or cannot be true is no time: the text is late, never live, and
    // is kept with no sending time. None, words, a number, a time with no offset, a day that does
    // not exist (Date.parse alone would make it a day in March), year zero (PostgreSQL has none),
    // a time out of every range, one longer ago than LINQ_RECONCILED_OLDEST_DAYS, and one in the
    // future, which would otherwise read as sent inside the 15 minutes.
    const february = `${clock.now().getUTCFullYear()}-02-30T10:00:00Z`;
    for (const sentAt of [
      null,
      undefined,
      "yesterday",
      1_764_000_000,
      minutesAgo(60).toISOString().replace("Z", ""),
      february,
      "0000-01-01T00:00:00.000Z",
      "-271821-04-20T00:00:00.000Z",
      minutesAgo((LINQ_RECONCILED_OLDEST_DAYS + 1) * 24 * 60).toISOString(),
      minutesAgo(-10).toISOString(),
      "2099-01-01T00:00:00Z",
    ]) {
      const read = readLinqEvent(
        received(clock, { reconciled_at: reconciled, sent_at: sentAt }),
        options,
      );
      expect(read.kind, String(sentAt)).toBe("message");
      if (read.kind === "message") {
        expect(read.event.late, String(sentAt)).toBe(true);
        expect(read.event, String(sentAt)).not.toHaveProperty("sentAt");
      }
    }
    // The oldest time believed, and a clock a little ahead of ours.
    const oldest = minutesAgo(LINQ_RECONCILED_OLDEST_DAYS * 24 * 60 - 1);
    const old = readLinqEvent(
      received(clock, { reconciled_at: reconciled, sent_at: oldest.toISOString() }),
      options,
    );
    expect(old.kind === "message" && old.event).toMatchObject({
      late: true,
      sentAt: oldest.toISOString(),
    });
    const ahead = readLinqEvent(
      received(clock, { reconciled_at: reconciled, sent_at: minutesAgo(-2).toISOString() }),
      options,
    );
    expect(ahead.kind === "message" && ahead.event).not.toHaveProperty("late");
    // Five minutes ago is live, and so is a text Linq did not recover.
    const fresh = readLinqEvent(
      received(clock, { reconciled_at: reconciled, sent_at: minutesAgo(5).toISOString() }),
      options,
    );
    const live = readLinqEvent(received(clock, { sent_at: anHourAgo.toISOString() }), options);
    for (const [read, at] of [
      [fresh, minutesAgo(5)],
      [live, anHourAgo],
    ] as const) {
      expect(read.kind).toBe("message");
      expect(read.kind === "message" && read.event).not.toHaveProperty("late");
      // A live text keeps the time Linq says it was sent, as a late one does.
      expect(read.kind === "message" && read.event).toMatchObject({ sentAt: at.toISOString() });
    }
    // A live text whose time cannot be read or believed is live, with no time.
    for (const sentAt of [null, "yesterday", minutesAgo(-10).toISOString()]) {
      const read = readLinqEvent(received(clock, { sent_at: sentAt }), options);
      expect(read.kind === "message" && read.event, String(sentAt)).not.toHaveProperty("late");
      expect(read.kind === "message" && read.event, String(sentAt)).not.toHaveProperty("sentAt");
    }

    // Through the route, from a buyer who has texted before: stored, with the mark, and answered
    // by nothing (test/late-text.test.ts holds the rest of what the runner does with it).
    const first = received(clock);
    expect(await (await deliver(app, first)).json()).toEqual({ status: "accepted" });
    const answered = calls.length;
    // Three hours on, a text sent an hour before: after the buyer's first, so it is theirs.
    clock.advanceMinutes(180);
    const sent = minutesAgo(60);
    const payload = received(clock, {
      sender_handle: first.data.sender_handle,
      reconciled_at: clock.now().toISOString(),
      sent_at: sent.toISOString(),
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });
    info.mockRestore();
    const [row] = await stored(app.ambaron, messageId(payload));
    expect(row?.payload).toMatchObject({ late: true, sentAt: sent.toISOString() });
    expect(row?.status).toBe("done");
    expect(calls).toHaveLength(answered);
  });

  it("answers 500 to a message it cannot read, so Linq retries, and logs no content", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const reached = vi.spyOn(app.ambaron.router, "ingestExternal");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { clock } = app;
    const phone = "+12025559876";

    const oldLayout = {
      api_version: "v3",
      webhook_version: "2025-01-01",
      event_type: "message.received",
      event_id: "2915e81c-5068-4796-ace2-21d2c94ad298",
      data: {
        chat_id: "8f392755-6865-4b18-880a-227f9d8b458f",
        from: phone,
        from_handle: { handle: phone, is_me: false },
        is_from_me: false,
        is_group: false,
        message: {
          id: "89e3566e-1d13-49e5-a8ee-48490d5bfeb7",
          parts: [{ type: "text", value: "a private sentence" }],
        },
        service: "iMessage",
      },
    };
    const unreadable: unknown[] = [
      oldLayout,
      received(clock, {}, { webhook_version: undefined }),
      // The new version's name over the old version's layout.
      { ...oldLayout, webhook_version: "2026-02-03" },
      received(clock, { id: undefined }),
      received(clock, { id: "i".repeat(201) }),
      received(clock, { id: "an id with spaces" }),
      received(clock, { id: `89e3566e${String.fromCharCode(0)}` }),
      received(clock, { service: "WhatsApp" }),
      received(clock, { parts: "a private sentence" }),
      received(clock, { parts: [{ type: "text", value: 7 }] }),
      received(clock, { chat: null }),
      received(clock, { sender_handle: phone }),
      { event_id: "no-type" },
      ["a private sentence"],
      null,
    ];
    for (const payload of unreadable) {
      const response = await deliver(app, payload);
      expect(response.status).toBe(500);
    }
    expect(logged).toHaveBeenCalledTimes(unreadable.length);
    const lines = logged.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(lines).toContain("linq: could not read event 2915e81c-5068-4796-ace2-21d2c94ad298");
    expect(lines).not.toContain(phone);
    expect(lines).not.toContain("a private sentence");
    expect(reached).not.toHaveBeenCalled();
    expect(await stored(app.ambaron, "89e3566e-1d13-49e5-a8ee-48490d5bfeb7")).toHaveLength(0);
  });

  it("acknowledges what could never be a customer's text, whatever else it leaves out", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const reached = vi.spyOn(app.ambaron.router, "ingestExternal");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { clock } = app;
    const ours = { handle: OUR_NUMBER, is_me: true };
    const email = { handle: "her@example.com", is_me: false };

    const never: Payload[] = [
      received(clock, {
        sender_handle: email,
        chat: { id: "c", is_group: null, owner_handle: ours },
      }),
      received(clock, { parts: [], chat: { id: "c", is_group: false, owner_handle: null } }),
      received(clock, { sender_handle: email, chat: { id: "c" } }),
      received(clock, { parts: [], chat: { id: "c" } }),
      received(clock, { parts: [{ type: "text", value: "" }], chat: { id: "c", is_group: null } }),
      received(clock, { direction: "outbound", sender_handle: ours, chat: { id: "c" } }),
    ];
    for (const payload of never) {
      const response = await deliver(app, payload);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ignored" });
      expect(await stored(app.ambaron, messageId(payload))).toHaveLength(0);
    }
    expect(logged).not.toHaveBeenCalled();
    expect(reached).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("answers 500 when a message does not say it is one person's thread to our own line", async () => {
    const { fn, calls } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const reached = vi.spyOn(app.ambaron.router, "ingestExternal");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { clock } = app;
    const ours = { handle: OUR_NUMBER, is_me: true };
    const longAgo = new Date(clock.now().getTime() - 16 * 60_000).toISOString();
    const late = { reconciled_at: clock.now().toISOString(), sent_at: longAgo };

    const unknown: [Payload, string][] = [
      [received(clock, { chat: { id: "c", is_group: false, owner_handle: null } }), "which line"],
      // A text recovered late is a text like any other, and is asked the same.
      [
        received(clock, { ...late, chat: { id: "c", is_group: null, owner_handle: null } }),
        "is a group",
      ],
      [received(clock, { chat: { id: "c", is_group: null, owner_handle: ours } }), "is a group"],
      [received(clock, { chat: { id: "c", is_group: null, owner_handle: null } }), "is a group"],
      [received(clock, { chat: { id: "c", is_group: false } }), "which line"],
      [received(clock, { chat: { id: "c", owner_handle: ours } }), "is a group"],
      [received(clock, { chat: { id: "c" } }), "is a group"],
      // An attachment or a card alone would become an event too, so the same is asked of it.
      [
        received(clock, {
          parts: [{ type: "media", url: "https://cdn.linqapp.com/p.jpg", mime_type: "image/jpeg" }],
          chat: { id: "c", is_group: null, owner_handle: ours },
        }),
        "is a group",
      ],
      [
        received(clock, {
          parts: [{ type: "app_clip", value: "https://clip.test" }],
          chat: { id: "c", is_group: false, owner_handle: null },
        }),
        "which line",
      ],
      [
        received(clock, { chat: { id: "c", is_group: false, owner_handle: { handle: null } } }),
        "layout",
      ],
    ];
    for (const [payload, reason] of unknown) {
      logged.mockClear();
      const response = await deliver(app, payload);
      expect(response.status).toBe(500);
      expect(logged.mock.calls.join(" ")).toContain(reason);
      expect(await stored(app.ambaron, messageId(payload))).toHaveLength(0);
    }
    expect(reached).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("logs the route and the kind of error, and nothing of the buyer's, when the router fails", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const printed = [
      vi.spyOn(console, "error").mockImplementation(() => {}),
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
    ];
    const lines = () =>
      printed.flatMap((spy) => spy.mock.calls.map((call) => call.join(" "))).join("\n");
    const payload = received(app.clock, {
      parts: [{ type: "text", value: "PRIVATE_REVIEW_TEXT" }],
    });
    // As the database driver fails: the row it was writing is in the message and the cause.
    class QueryError extends Error {}
    const failure = new QueryError(
      `Failed query: insert into events params: ${sender(payload)} PRIVATE_REVIEW_TEXT`,
      { cause: new Error(`${sender(payload)} PRIVATE_REVIEW_TEXT`) },
    );
    vi.spyOn(app.ambaron.router, "ingestExternal").mockRejectedValue(failure);

    const response = await deliver(app, payload);
    // Still an error answer, so Linq sends it again.
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal error" });
    expect(lines()).toBe("http: POST /webhooks/linq failed (QueryError)");

    const token = "tok_live_abcdefghijklmnopqrstuvwxyz0123456789";
    vi.spyOn(app.ambaron.approvals, "view").mockRejectedValue(new Error(`no row for ${token}`));
    vi.spyOn(app.ambaron.approvals, "redeem").mockRejectedValue(new Error(`no row for ${token}`));
    expect((await app.ambaron.http.request(`/a/${token}`)).status).toBe(500);
    expect((await app.ambaron.http.request(`/a/${token}`, { method: "POST" })).status).toBe(500);
    expect(lines()).toContain("http: GET /a/:token failed (Error)");
    expect(lines()).toContain("http: POST /a/:token failed (Error)");
    expect(lines()).not.toContain(token);
    expect(lines()).not.toContain("PRIVATE_REVIEW_TEXT");
    expect(lines()).not.toContain(sender(payload));
  });

  it("stores a text that holds a NUL or half a character, with a mark in its place", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const mark = String.fromCharCode(0xfffd);
    for (const bad of [
      String.fromCharCode(0),
      String.fromCharCode(0xd800),
      String.fromCharCode(0xdc00),
    ]) {
      const payload = received(app.clock, {
        parts: [{ type: "text", value: `PRIVATE_REVIEW_TEXT${bad}TAIL` }],
      });
      const response = await deliver(app, payload);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "accepted" });
      const rows = await stored(app.ambaron, messageId(payload));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.payload).toMatchObject({ body: `PRIVATE_REVIEW_TEXT${mark}TAIL` });
    }
    // A whole character outside the basic plane is left as it is.
    const nails = String.fromCodePoint(0x1f485);
    const whole = received(app.clock, { parts: [{ type: "text", value: `gel ${nails}` }] });
    await deliver(app, whole);
    expect((await stored(app.ambaron, messageId(whole)))[0]?.payload).toMatchObject({
      body: `gel ${nails}`,
    });
  });

  it("stores a message whose attachment's address or type holds a NUL or half a character", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const nul = String.fromCharCode(0);
    const half = String.fromCharCode(0xd800);
    const payload = received(app.clock, {
      parts: [
        { type: "media", url: `https://cdn.linqapp.com/a${nul}.jpg`, mime_type: "image/jpeg" },
        { type: "media", url: `https://cdn.linqapp.com/b${half}.jpg`, mime_type: "image/jpeg" },
        {
          type: "media",
          url: "https://cdn.linqapp.com/c.jpg",
          mime_type: `image/${nul}jp${half}eg`,
        },
      ],
    });
    const response = await deliver(app, payload);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "accepted" });
    const row = (await stored(app.ambaron, messageId(payload)))[0]?.payload;
    expect(row).toMatchObject({ body: LINQ_MEDIA_ONLY_BODY });
    // No address is stored with the event, usable or not.
    expect(row).not.toHaveProperty("media");
    expect(JSON.stringify(row)).not.toContain("cdn.linqapp.com");
    const read = readLinqEvent(payload, { ourNumber: OUR_NUMBER, now: app.clock.now() });
    expect(read.kind === "message" && read.attachments).toBe(3);

    // Attachments with no usable address at all still count as a message.
    const none = received(app.clock, {
      parts: [
        { type: "media", url: `https://cdn.linqapp.com/a${nul}.jpg`, mime_type: "image/jpeg" },
      ],
    });
    expect(await (await deliver(app, none)).json()).toEqual({ status: "accepted" });
    const kept = (await stored(app.ambaron, messageId(none)))[0]?.payload as Record<
      string,
      unknown
    >;
    expect(kept.body).toBe(LINQ_MEDIA_ONLY_BODY);
    expect(kept.media).toBeUndefined();
  });

  it("keeps a card or app message as one fixed marker, and none of the card's own words", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const appCard = {
      type: "imessage_app",
      app: { name: "CARD_APP_NAME", bundle_id: "com.example.card" },
      url: "https://card.test/CARD_ADDRESS",
      fallback_text: "CARD_FALLBACK_WORDS",
      layout: { title: "CARD_TITLE", subtitle: "CARD_SUBTITLE" },
    };
    const clip = {
      type: "app_clip",
      value: "https://clip.test/CARD_ADDRESS",
      title: "CARD_TITLE",
      description: "CARD_DESCRIPTION",
    };
    const cases: [unknown[], string][] = [
      [[appCard], LINQ_UNREADABLE_PART_BODY],
      [[clip], LINQ_UNREADABLE_PART_BODY],
      [[{ type: "a_kind_from_next_year", value: "CARD_WORDS" }], LINQ_UNREADABLE_PART_BODY],
      [
        [
          { type: "text", value: "Book this one" },
          appCard,
          clip,
          { type: "text", value: "please" },
        ],
        `Book this one\n${LINQ_UNREADABLE_PART_BODY}\nplease`,
      ],
    ];
    for (const [parts, body] of cases) {
      const payload = received(app.clock, { parts });
      const response = await deliver(app, payload);
      expect(await response.json()).toEqual({ status: "accepted" });
      const [row] = await stored(app.ambaron, messageId(payload));
      expect((row?.payload as { body: string } | undefined)?.body).toBe(body);
      expect(JSON.stringify(row?.payload)).not.toContain("CARD_");
    }
  });

  it("reads text, link and media parts, and marks a message that is only an attachment", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const photo = {
      type: "media",
      id: "f13dda7d-ecac-49eb-b3fe-16fe286abf19",
      filename: "photo.jpg",
      mime_type: "image/jpeg",
      size_bytes: 245_678,
      url: "https://cdn.linqapp.com/attachments/a1b2c3d4/photo.jpg?signature=abc",
    };

    const mixed = received(app.clock, {
      parts: [
        { type: "text", value: "Like this one" },
        { type: "link", value: "https://shop.test/dress" },
        photo,
        { type: "media", url: "not an address", mime_type: "image/png" },
        { type: "app_clip" },
        { type: "text", value: "in a medium" },
      ],
      service: "RCS",
    });
    expect(await (await deliver(app, mixed)).json()).toEqual({ status: "accepted" });
    expect((await stored(app.ambaron, messageId(mixed)))[0]?.payload).toMatchObject({
      // The router's channels have no RCS.
      channel: "sms",
      body: `Like this one\nhttps://shop.test/dress\n${LINQ_UNREADABLE_PART_BODY}\nin a medium`,
    });
    // The attachment's address is not in what is stored.
    const storedMixed = (await stored(app.ambaron, messageId(mixed)))[0]?.payload;
    expect(storedMixed).not.toHaveProperty("media");
    expect(JSON.stringify(storedMixed)).not.toContain("signature=abc");
    const readMixed = readLinqEvent(mixed, { ourNumber: OUR_NUMBER, now: app.clock.now() });
    expect(readMixed.kind === "message" && readMixed.attachments).toBe(2);

    const only = received(app.clock, { parts: [photo], service: "SMS" });
    expect(await (await deliver(app, only)).json()).toEqual({ status: "accepted" });
    expect((await stored(app.ambaron, messageId(only)))[0]?.payload).toMatchObject({
      channel: "sms",
      body: LINQ_MEDIA_ONLY_BODY,
    });
    expect((await stored(app.ambaron, messageId(only)))[0]?.payload).not.toHaveProperty("media");
  });

  it("keeps none of a text that is too long, so that no cut instruction is acted on", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const photo = { type: "media", url: "https://cdn.linqapp.com/p.jpg", mime_type: "image/jpeg" };
    const long = received(app.clock, {
      parts: [{ type: "text", value: `${"a".repeat(9998)}\nDo NOT book it` }, photo],
    });
    expect(await (await deliver(app, long)).json()).toEqual({ status: "accepted" });
    const [row] = await stored(app.ambaron, messageId(long));
    expect(row?.payload).toMatchObject({ body: LINQ_TOO_LONG_BODY });
    expect(row?.payload).not.toHaveProperty("media");
    expect(JSON.stringify(row?.payload)).not.toContain("aaaa");
    expect(JSON.stringify(row?.payload)).not.toContain("Do NOT book it");

    // Split over parts it is just as long.
    const options = { ourNumber: OUR_NUMBER, now: app.clock.now() };
    const split = readLinqEvent(
      received(app.clock, {
        parts: [
          { type: "text", value: "a".repeat(6000) },
          { type: "link", value: `https://shop.test/${"b".repeat(4000)}` },
        ],
      }),
      options,
    );
    expect(split.kind === "message" && split.event.body).toBe(LINQ_TOO_LONG_BODY);

    // Exactly as long as the router takes is kept whole.
    const most = `${"a".repeat(9985)}\nDo NOT book it`;
    expect(most).toHaveLength(10_000);
    const whole = readLinqEvent(
      received(app.clock, { parts: [{ type: "text", value: most }] }),
      options,
    );
    expect(whole.kind === "message" && whole.event.body).toBe(most);
  });

  it("never lets a card's marker push the buyer's own words over the limit", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const clip = { type: "app_clip", value: "https://clip.test" };
    const buyerText = `${"x".repeat(9939)}Do NOT book it`;
    expect(buyerText).toHaveLength(9953);
    const payload = received(app.clock, { parts: [{ type: "text", value: buyerText }, clip] });
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });
    // The marker does not fit beside the buyer's words, so it is the marker that goes.
    expect((await stored(app.ambaron, messageId(payload)))[0]?.payload).toMatchObject({
      body: buyerText,
    });

    const options = { ourNumber: OUR_NUMBER, now: app.clock.now() };
    const bodyOf = (parts: unknown[]) => {
      const read = readLinqEvent(received(app.clock, { parts }), options);
      return read.kind === "message" ? read.event.body : read.kind;
    };
    const full = "y".repeat(10_000);
    expect(bodyOf([{ type: "text", value: full }, clip])).toBe(full);
    expect(bodyOf([clip, { type: "text", value: full }])).toBe(full);
    expect(bodyOf([{ type: "text", value: `${full}y` }, clip])).toBe(LINQ_TOO_LONG_BODY);
    // With room for it, the marker is there: 10,000 less the marker and the line break.
    const room = "z".repeat(10_000 - LINQ_UNREADABLE_PART_BODY.length - 1);
    expect(bodyOf([{ type: "text", value: room }, clip])).toBe(
      `${room}\n${LINQ_UNREADABLE_PART_BODY}`,
    );
    expect(bodyOf([{ type: "text", value: `${room}z` }, clip])).toBe(`${room}z`);
  });

  it("counts every attachment that comes in", () => {
    const clock = new ManualClock();
    const many = received(clock, {
      parts: Array.from({ length: 45 }, (_, index) => ({
        type: "media",
        url: `https://cdn.linqapp.com/${index}.jpg`,
        mime_type: "image/jpeg",
      })),
    });
    const read = readLinqEvent(many, { ourNumber: OUR_NUMBER, now: clock.now() });
    expect(read.kind === "message" && read.attachments).toBe(45);
  });

  it("never throws, whatever it is handed", () => {
    const options = { ourNumber: OUR_NUMBER, now: new Date() };
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("a trap");
        },
      },
    );
    for (const raw of [undefined, null, 0, "text", [], {}, { event_type: 5 }, hostile]) {
      expect(readLinqEvent(raw, options).kind).toBe("unreadable");
    }
    expect(readLinqEvent({ event_type: "message.failed", data: null }, options).kind).toBe(
      "ignored",
    );
  });

  it("does not exist when Linq is not configured", async () => {
    const ambaron = createAmbaron(loadConfig({ AMBARON_ENV: "development" } as NodeJS.ProcessEnv), {
      mayTextFor: async () => true,
      database,
    });
    expect(ambaron.fakes?.messaging).toBeInstanceOf(FakeMessaging);
    expect(
      (await ambaron.http.request("/webhooks/linq", { method: "POST", body: "{}" })).status,
    ).toBe(404);
    // The stand-in for texting is in use, so its development endpoint is there.
    expect(
      (await ambaron.http.request("/dev/text", { method: "POST", body: "not json" })).status,
    ).toBe(400);
  });

  it("does not exist when the adapters were supplied by hand", async () => {
    const ambaron = createAmbaron(loadConfig(linqEnv), {
      mayTextFor: async () => true,
      database,
      adapters: { messaging: new FakeMessaging() },
    });
    expect(
      (await ambaron.http.request("/webhooks/linq", { method: "POST", body: "{}" })).status,
    ).toBe(404);
  });
});

/** The words a recorded text carries. */
const bodyOf = (action: { payload: unknown } | undefined) =>
  (action?.payload as { body?: string } | undefined)?.body;

describe("the whole app on Linq", () => {
  it("answers a signed text through Linq, with the action's own key", async () => {
    let answered = 900;
    const { fn, calls } = fakeFetch(() => acceptedResponse(uuid(++answered)));
    const app = linqApp(fn, "Which salon?");
    const payload = received(app.clock);
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });

    // The buyer's first text is welcomed by code first, and the model's reply follows.
    const texts = await textActions(app.ambaron, sender(payload));
    const welcome = texts.find((action) => bodyOf(action) === WELCOME_TEXT);
    const action = texts.find((action) => bodyOf(action) === "Which salon?");
    expect(texts).toHaveLength(2);
    expect(welcome?.status).toBe("sent");
    expect(welcome?.providerRef).toBe(uuid(901));
    expect(action?.status).toBe("sent");
    expect(action?.providerRef).toBe(uuid(902));
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.url)).toEqual([CHATS_URL, CHATS_URL]);
    expect(calls[0]?.json).toEqual({
      from: OUR_NUMBER,
      to: [sender(payload)],
      message: {
        parts: [{ type: "text", value: WELCOME_TEXT }],
        idempotency_key: welcome?.idempotencyKey,
      },
    });
    expect(calls[1]?.json).toEqual({
      from: OUR_NUMBER,
      to: [sender(payload)],
      message: {
        parts: [{ type: "text", value: "Which salon?" }],
        idempotency_key: action?.idempotencyKey,
      },
    });
    // The texting stand-in exists and was not used.
    expect(app.ambaron.fakes?.messaging.attempts).toBe(0);
  });

  it("records a refusal by Linq as failed", async () => {
    const { fn, calls } = fakeFetch(() => linqError(403, 2024, "Recipient has opted out"));
    const app = linqApp(fn);
    const payload = received(app.clock);
    await deliver(app, payload);

    // The welcome and the model's reply that follows it, each refused.
    const texts = await textActions(app.ambaron, sender(payload));
    expect(texts.map(bodyOf).sort()).toEqual(["Got it.", WELCOME_TEXT].sort());
    for (const action of texts) {
      expect(action.status).toBe("failed");
      expect(action.error).toContain("Linq code 2024");
      // Linq's id for the request is kept with the refusal, so it can be looked up with Linq.
      expect(action.error).toContain(`Linq trace ${LINQ_TRACE}`);
      expect(action.error).not.toContain("opted out");
      expect(action.error).not.toContain(API_KEY);
    }
    expect(calls).toHaveLength(2);
  });

  /** After an unknown outcome, nothing that can happen next may send those texts again. */
  async function neverSentAgain(app: { ambaron: Ambaron; clock: ManualClock }, payload: Payload) {
    // The welcome and the model's reply that follows it.
    const texts = await textActions(app.ambaron, sender(payload));
    expect(texts.map(bodyOf).sort()).toEqual(["Got it.", WELCOME_TEXT].sort());
    expect(texts.map((action) => action.status)).toEqual(["unknown", "unknown"]);

    await app.ambaron.housekeeping();
    app.clock.advanceMinutes(15);
    await app.ambaron.housekeeping();
    expect(await (await deliver(app, payload)).json()).toEqual({ status: "duplicate" });
    const [event] = await stored(app.ambaron, messageId(payload));
    await app.ambaron.runner.processEvent(event?.id ?? "");
    app.clock.advanceMinutes(15);
    await app.ambaron.housekeeping();

    const after = await textActions(app.ambaron, sender(payload));
    expect(after.map((action) => action.status)).toEqual(["unknown", "unknown"]);
    return texts.map((action) => action.idempotencyKey);
  }

  it("records a 503 as unknown and never sends that text again", async () => {
    const { fn, calls } = fakeFetch(() => linqError(503, 4004, "temporarily unavailable"));
    const app = linqApp(fn);
    const payload = received(app.clock);
    await deliver(app, payload);

    const keys = await neverSentAgain(app, payload);
    for (const key of keys) {
      expect(calls.filter((call) => call.json.message.idempotency_key === key)).toHaveLength(1);
    }
    expect(calls).toHaveLength(2);
  });

  it("records a request that failed on the way as unknown and never sends that text again", async () => {
    const { fn, calls } = fakeFetch(() => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    const app = linqApp(fn);
    const payload = received(app.clock);
    await deliver(app, payload);

    const keys = await neverSentAgain(app, payload);
    for (const key of keys) {
      expect(calls.filter((call) => call.json.message.idempotency_key === key)).toHaveLength(1);
    }
    expect(calls).toHaveLength(2);
  });

  it("records the adapter's own timeout as unknown", async () => {
    // The timeout cannot be set through the settings, so the adapter is handed in, and the
    // text arrives the way the test harness delivers one.
    const { fn, calls } = fakeFetch(
      (call) =>
        new Promise<Response>((_, reject) => {
          call.init.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const ambaron = createAmbaron(loadConfig(linqEnv), {
      mayTextFor: async () => true,
      database,
      model: new ScriptedModel(replyOnce("Got it.")),
      clock: new ManualClock(),
      vault: Vault.ephemeral(),
      adapters: {
        messaging: new LinqMessaging({
          apiKey: API_KEY,
          fromNumber: OUR_NUMBER,
          timeoutMs: 40,
          fetch: fn,
        }),
      },
    });
    const phone = newPhone();
    await ambaron.router.ingestExternal({
      type: "message.received",
      source: "linq",
      externalId: `timeout-${++counter}`,
      channel: "imessage",
      from: phone,
      body: "hello",
    });
    // The welcome and the model's reply that follows it.
    const texts = await textActions(ambaron, phone);
    expect(texts).toHaveLength(2);
    for (const action of texts) {
      expect(action.status).toBe("unknown");
      expect(action.error).toContain("did not answer in time");
    }
    await ambaron.housekeeping();
    expect(calls).toHaveLength(2);
  });

  /** A model that asks to pay the buyer's salon, which needs their tap and so sends an approval link. */
  const paymentScript = (request: ModelRequest): ModelResponse => {
    if (startedBy(request) !== PAY_ASK || toolOutputs(request).length >= 1) {
      return { toolCalls: [] };
    }
    return {
      toolCalls: [
        toolCall("propose_payment", {
          amount_cents: 4500,
          payee: "Halo Nails",
          reason: "a deposit",
        }),
      ],
    };
  };

  const PAY_ASK = "Pay the deposit at Halo Nails";

  /** Runs a conversation up to the approval text, which Linq answers as the test says. */
  async function sendApprovalText(answer: (token: string) => Response) {
    const tokens: string[] = [];
    const { fn } = fakeFetch((call) => {
      const token = /\/a\/([A-Za-z0-9_-]+)/.exec(call.json.message.parts[0]?.value ?? "")?.[1];
      if (!token) {
        return acceptedResponse();
      }
      tokens.push(token);
      return answer(token);
    });
    const app = linqApp(fn, paymentScript);
    const first = received(app.clock);
    await deliver(app, first);
    const phone = sender(first);
    const [identity] = await systemRun(app.ambaron.db, (tx) =>
      tx
        .select({ customerId: customerIdentities.customerId })
        .from(customerIdentities)
        .where(eq(customerIdentities.value, phone)),
    );
    const scope = customerScope(app.ambaron.db, identity?.customerId ?? "");
    const response = await deliver(
      app,
      received(app.clock, {
        sender_handle: { handle: phone, is_me: false },
        parts: [{ type: "text", value: PAY_ASK }],
      }),
    );
    expect(tokens).toHaveLength(1);
    const token = tokens[0] ?? "";
    expect(token.length).toBeGreaterThanOrEqual(40);
    /** True if any 20 characters in a row of the token are in the text. */
    const holdsToken = (text: string) =>
      Array.from({ length: token.length - 19 }, (_, at) => token.slice(at, at + 20)).some((slice) =>
        text.includes(slice),
      );
    return { app, phone, scope, token, response, holdsToken };
  }

  it.each([
    ["an unknown outcome", 503, 4004, "unknown"],
    ["a refusal", 403, 2005, "failed"],
    ["a refusal because the line is unpublished", 403, 2033, "failed"],
  ])(
    "stores no part of an approval link that Linq's error repeats, after %s",
    async (_name, status, code, expected) => {
      // Padded so that a cut at 200 characters would fall one short of the token's end.
      const { app, phone, token, holdsToken } = await sendApprovalText((token) =>
        linqError(status, code, "X".repeat(158) + token),
      );
      // A text that was refused never reached the buyer, so its link is ended. One whose outcome
      // is not known may have reached them, so its link stays.
      expect((await app.ambaron.approvals.view(token))?.state).toBe(
        expected === "failed" ? "expired" : "pending",
      );
      const texts = await textActions(app.ambaron, phone);
      const carried = texts.filter((action) => action.status === expected);
      expect(carried).toHaveLength(1);
      const everything = JSON.stringify(texts.map((action) => action.error));
      expect(everything).toContain(`Linq code ${code}`);
      expect(holdsToken(everything)).toBe(false);
      expect(everything).not.toContain("XXXX");
    },
  );

  it.each([
    ["the link's token", (token: string) => token],
    ["the token and a NUL", (token: string) => `${token}${String.fromCharCode(0)}`],
    ["the token after a real id", (token: string) => `${uuid(7)}${token}`],
  ])("stores no approval link that comes back as the message id: %s", async (_name, id) => {
    const printed = [
      vi.spyOn(console, "error").mockImplementation(() => {}),
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
    ];
    const { app, phone, scope, response, holdsToken } = await sendApprovalText(
      (token) =>
        new Response(JSON.stringify({ chat: { id: "chat-1", message: { id: id(token) } } }), {
          status: 201,
        }),
    );
    expect(response.status).toBe(200);
    const texts = await textActions(app.ambaron, phone);
    // The approval text is the one that is not "sent": it probably went out, unmatched. The
    // one that was sent is code's welcome to the first text.
    expect(texts.filter((action) => action.status === "unknown")).toHaveLength(1);
    expect(texts.filter((action) => action.status === "sent").map(bodyOf)).toEqual([WELCOME_TEXT]);
    const kept = await scope.run((tx) => tx.select().from(messages));
    expect(holdsToken(JSON.stringify(texts))).toBe(false);
    expect(holdsToken(JSON.stringify(kept))).toBe(false);
    expect(holdsToken(JSON.stringify(printed.flatMap((spy) => spy.mock.calls)))).toBe(false);
  });

  it("does not take its own API key, echoed back, as a message id", async () => {
    // A key in the shape of a UUID, which would pass as an id.
    const key = "0a1b2c3d-4e5f-4a6b-8c7d-9e8f7a6b5c4d";
    const echoed = fakeFetch(() => acceptedResponse(key.toUpperCase()));
    const linq = new LinqMessaging({ apiKey: key, fromNumber: OUR_NUMBER, fetch: echoed.fn });
    const result = await outcome(linq.send(hello, "k"));
    expect(result.definite).toBe(false);
    expect(result.message.toLowerCase()).not.toContain(key);

    const { fn, calls } = fakeFetch(() => acceptedResponse(key));
    const clock = new ManualClock();
    const ambaron = createAmbaron(loadConfig({ ...linqEnv, LINQ_API_KEY: key }), {
      mayTextFor: async () => true,
      database,
      model: new ScriptedModel(replyOnce("Got it.")),
      clock,
      vault: Vault.ephemeral(),
      fetch: fn,
    });
    const payload = received(clock);
    await deliver({ ambaron, clock }, payload);
    // The welcome and the model's reply that follows it, each answered with the key.
    expect(calls).toHaveLength(2);
    const texts = await textActions(ambaron, sender(payload));
    expect(texts.map((action) => action.status)).toEqual(["unknown", "unknown"]);
    const kept = await customerScope(ambaron.db, texts[0]?.customerId ?? "").run((tx) =>
      tx.select().from(messages),
    );
    expect(JSON.stringify([texts, kept]).toLowerCase()).not.toContain(key);
  });

  it("has no way to pose as a customer in development once Linq is connected", async () => {
    const { fn } = fakeFetch(() => acceptedResponse());
    const { ambaron } = linqApp(fn);
    const posed = await ambaron.http.request("/dev/text", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: newPhone(), body: "hi" }),
    });
    expect(posed.status).toBe(404);
    // Our own code's door for a report from outside stays: it poses as nobody's text.
    expect(
      (await ambaron.http.request("/dev/outside-report", { method: "POST", body: "not json" }))
        .status,
    ).toBe(400);
    const outbox = await ambaron.http.request("/dev/outbox");
    expect(await outbox.json()).toEqual({ texts: [] });
  });

  it("starts in production with Linq connected, and refuses production without it", async () => {
    const production = {
      ...linqEnv,
      SIGNUP_REQUIRED: "on",
      AMBARON_ENV: "production",
      BUYER_MAIL: "ses",
      SES_REGION: "us-east-1",
      SES_ACCESS_KEY_ID: "AKIAUNUSEDUNUSED0000",
      SES_SECRET_ACCESS_KEY: "unused-secret",
      BUYER_MAIL_FROM: "signin@example.org",
      ALERT_MAIL_POSTAL_ADDRESS: "100 Example Street, Miami, FL 33101",
      DATABASE_URL: "postgres://unused",
      AMBARON_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
      OPENAI_API_KEY: "unused",
      CLIENT_ADDRESS_HEADER: "true-client-ip",
      PUBLIC_BASE_URL: "https://ambaron.test",
    } as NodeJS.ProcessEnv;
    // Texting is the one provider production needs. Nothing else is a stand-in it refuses.
    const ambaron = createAmbaron(loadConfig(production), { database });
    expect(ambaron.fakes?.messaging).toBeInstanceOf(FakeMessaging);
    for (const path of ["/dev/text", "/dev/outside-report", "/dev/outbox"]) {
      expect((await ambaron.http.request(path, { method: "POST" })).status, path).toBe(404);
    }
    const { LINQ_API_KEY, LINQ_WEBHOOK_SECRET, LINQ_FROM_NUMBER, ...withoutLinq } = production;
    expect([LINQ_API_KEY, LINQ_WEBHOOK_SECRET, LINQ_FROM_NUMBER].every(Boolean)).toBe(true);
    expect(() => createAmbaron(loadConfig(withoutLinq), { database })).toThrow(
      "production needs a real texting provider, and none is connected",
    );
  });
});

describe("a chat's health that Linq's webhook carries", () => {
  it("is recorded for the buyer's conversation after the text is stored, and from a delivery that is otherwise ignored", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const chatId = randomUUID();
    const chat = (status: string, updatedAt: string) => ({
      id: chatId,
      is_group: false,
      owner_handle: { handle: OUR_NUMBER, is_me: true },
      health_status: healthOf(status, updatedAt),
    });
    const first = received(app.clock, { chat: chat("HEALTHY", "2026-11-30T10:00:00.000Z") });
    expect(await (await deliver(app, first)).json()).toEqual({ status: "accepted" });
    const phone = sender(first);
    const health = async () => {
      const [row] = await systemRun(app.ambaron.db, (tx) =>
        tx
          .select({ status: conversations.providerHealth, at: conversations.providerHealthAt })
          .from(conversations)
          .where(eq(conversations.providerChatId, chatId)),
      );
      return row;
    };
    expect(await health()).toEqual({
      status: "healthy",
      at: new Date("2026-11-30T10:00:00.000Z"),
    });
    // A message.delivered about our reply carries a newer word, and is acknowledged as before.
    const delivered = chatEvent("message.delivered", chat("AT_RISK", "2026-11-30T10:05:00.000Z"));
    expect(await (await deliver(app, delivered)).json()).toEqual({ status: "ignored" });
    expect(await health()).toEqual({
      status: "at_risk",
      at: new Date("2026-11-30T10:05:00.000Z"),
    });
    // A late delivery of an older word changes nothing.
    await deliver(app, chatEvent("message.read", chat("HEALTHY", "2026-11-30T10:01:00.000Z")));
    expect((await health())?.status).toBe("at_risk");
    // Only the fixed words and the status reach the log.
    const logged = info.mock.calls.map((call) => String(call[0]));
    expect(logged).toContain("linq: chat health at_risk: recorded");
    expect(logged).toContain("linq: chat health healthy: older");
    expect(JSON.stringify(logged)).not.toContain(chatId);
    expect(JSON.stringify(logged)).not.toContain(phone);
  });

  it("is not recorded from a delivery that fails its signature check", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { fn } = fakeFetch(() => acceptedResponse());
    const app = linqApp(fn);
    const chatId = randomUUID();
    const chat = {
      id: chatId,
      is_group: false,
      owner_handle: { handle: OUR_NUMBER, is_me: true },
      health_status: healthOf("HEALTHY", "2026-11-30T10:00:00.000Z"),
    };
    await deliver(app, received(app.clock, { chat }));
    const forged = chatEvent("message.sent", {
      ...chat,
      health_status: healthOf("CRITICAL", "2026-11-30T11:00:00.000Z"),
    });
    expect((await deliver(app, forged, { secret: OTHER_SECRET })).status).toBe(401);
    const [row] = await systemRun(app.ambaron.db, (tx) =>
      tx
        .select({ status: conversations.providerHealth })
        .from(conversations)
        .where(eq(conversations.providerChatId, chatId)),
    );
    expect(row?.status).toBe("healthy");
  });
});

describe("a text Linq took and then could not deliver", () => {
  it("is marked as not delivered by its stored reference, and stays recorded as sent", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { fn } = fakeFetch(() => acceptedResponse());
      const app = linqApp(fn);
      const payload = received(app.clock);
      expect(await (await deliver(app, payload)).json()).toEqual({ status: "accepted" });
      const [before] = await textActions(app.ambaron, sender(payload));
      expect(before).toMatchObject({ status: "sent", undeliveredAt: null });

      const report = {
        webhook_version: "2026-02-03",
        event_type: "message.failed",
        event_id: "evt-failed-after-accept",
        data: {
          chat_id: "chat-1",
          message_id: before?.providerRef,
          code: 4005,
          reason: "Message send failed",
        },
      };
      // A report that is not signed changes nothing.
      expect((await deliver(app, report, { secret: "not the secret" })).status).toBe(401);
      expect((await textActions(app.ambaron, sender(payload)))[0]?.undeliveredAt).toBeNull();

      const failed = await deliver(app, report);
      expect(failed.status).toBe(200);
      expect(await failed.json()).toEqual({ status: "ignored" });
      const [after] = await textActions(app.ambaron, sender(payload));
      // It did go out, and the record still says so. That it did not arrive is beside it.
      expect(after?.status).toBe("sent");
      expect(after?.undeliveredAt).not.toBeNull();
    } finally {
      warned.mockRestore();
    }
  });
});

describe("a search's first cards whose photos Linq refuses", () => {
  it("reach the buyer as words, and the search is read back and becomes active", async () => {
    const withPictures: Call[] = [];
    const { fn, calls } = fakeFetch((call) => {
      // As on 2026-11-29: the whole text refused with HTTP 400 and code 1005.
      if (call.json.message.parts.some((part) => part.type === "media")) {
        withPictures.push(call);
        return linqError(400, 1005, "Parameter validation failed for the attachment");
      }
      return acceptedResponse();
    });
    const app = linqApp(fn, searchScript({ "find me a cr-v": once("save_search", CRV) }));
    const first = received(app.clock, { parts: [{ type: "text", value: "hi" }] });
    await deliver(app, first);
    const phone = sender(first);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await deliver(
        app,
        received(app.clock, {
          sender_handle: { handle: phone, is_me: false },
          parts: [{ type: "text", value: "find me a cr-v" }],
        }),
      );
      await app.ambaron.inlineQueue?.drain();
    } finally {
      warned.mockRestore();
    }

    // The read-back was offered with its photos once, and then as its words under its own key.
    expect(withPictures).toHaveLength(1);
    const key = withPictures[0]?.json.message.idempotency_key ?? "";
    const after = calls.slice(calls.indexOf(withPictures[0] as Call) + 1);
    expect(after).toHaveLength(1);
    expect(after[0]?.json.message.idempotency_key).toBe(`${key}:without-pictures`);
    const words = after[0]?.json.message.parts ?? [];
    expect(words.map((part) => part.type)).toEqual(["text"]);
    // The read-back's words first, then the cards, as in the text with its photos.
    expect(words[0]?.value).toMatch(/^Watching for: Honda CR-V\./);
    expect(words[0]?.value).toMatch(/\n\nHere are the newest matches\.\n\n1\. \d{4} Honda CR-V/);
    expect(JSON.stringify(calls)).not.toContain("Parameter validation failed");

    const [identity] = await systemRun(app.ambaron.db, (tx) =>
      tx
        .select({ customerId: customerIdentities.customerId })
        .from(customerIdentities)
        .where(eq(customerIdentities.value, phone)),
    );
    const scope = customerScope(app.ambaron.db, identity?.customerId ?? "");
    const [search] = await scope.run((tx) => tx.select().from(searches));
    expect(search?.status).toBe("active");
    const [readBack] = await scope.run((tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.id, search?.readBackActionId ?? "")),
    );
    expect(readBack).toMatchObject({ status: "sent", idempotencyKey: key });
    expect(readBack?.error).toContain("without its pictures");
    // With Linq's id for the refused request, so that the refusal can be looked up with Linq.
    expect(readBack?.error).toContain(`(HTTP 400, code 1005, trace ${LINQ_TRACE})`);
    expect(readBack?.error).not.toContain("validation");
  });

  it("records the text unknown when the words alone get no clear answer, shows no car, and sends nothing again", async () => {
    const { fn, calls } = fakeFetch((call) => {
      if (call.json.message.parts.some((part) => part.type === "media")) {
        return linqError(400, 5007, "The attachment could not be fetched");
      }
      if (call.json.message.idempotency_key.endsWith(":without-pictures")) {
        return new Response(JSON.stringify({ success: false }), { status: 503 });
      }
      return acceptedResponse();
    });
    const app = linqApp(fn, searchScript({ "find me a cr-v": once("save_search", CRV) }));
    const first = received(app.clock, { parts: [{ type: "text", value: "hi" }] });
    await deliver(app, first);
    const phone = sender(first);
    const before = calls.length;
    await deliver(
      app,
      received(app.clock, {
        sender_handle: { handle: phone, is_me: false },
        parts: [{ type: "text", value: "find me a cr-v" }],
      }),
    );
    await app.ambaron.inlineQueue?.drain();

    const [identity] = await systemRun(app.ambaron.db, (tx) =>
      tx
        .select({ customerId: customerIdentities.customerId })
        .from(customerIdentities)
        .where(eq(customerIdentities.value, phone)),
    );
    const scope = customerScope(app.ambaron.db, identity?.customerId ?? "");
    const [search] = await scope.run((tx) => tx.select().from(searches));
    expect(search?.status).toBe("pending");
    const readBackId = search?.readBackActionId ?? "";
    const actionOf = async () =>
      (await scope.run((tx) => tx.select().from(actions).where(eq(actions.id, readBackId))))[0];
    const readBack = await actionOf();
    expect(readBack?.status).toBe("unknown");
    expect(readBack?.error).not.toContain("without its pictures");
    expect(readBack?.error).not.toContain("could not be fetched");
    const cars = await scope.run((tx) => tx.select().from(listings));
    expect(cars.length).toBeGreaterThan(0);
    expect(cars.every((car) => car.status === "considered")).toBe(true);

    // Nothing that can happen next sends it again, under either key.
    expect(await app.ambaron.outbox.dispatch(scope, readBackId)).toEqual({ status: "skipped" });
    app.clock.advanceMinutes(30);
    await app.ambaron.housekeeping();
    await app.ambaron.inlineQueue?.drain();
    const key = readBack?.idempotencyKey ?? "";
    const forIt = calls.filter((call) =>
      [key, `${key}:without-pictures`].includes(call.json.message.idempotency_key),
    );
    expect(forIt.map((call) => call.json.message.idempotency_key)).toEqual([
      key,
      `${key}:without-pictures`,
    ]);
    expect(calls.length - before).toBe(2);
    expect((await actionOf())?.status).toBe("unknown");
  });
});
