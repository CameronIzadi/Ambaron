// The Linq adapter's send side for pictures: a picture by address. Written from Linq's
// documentation as a research helper read it on 2026-11-15. None of this has met the live
// service.
// Nothing here reaches the network: every request goes to a fetch the test made.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { LinqMessaging } from "../src/channels/linq.js";
import {
  DefiniteFailure,
  type OutboundMedia,
  type OutboundMessage,
} from "../src/channels/types.js";

// Made up for these tests. None of them is a real key, number or address.
const API_KEY = "linq-test-key-that-must-not-leak";
const OUR_NUMBER = "+15550109999";
const BUYER_NUMBER = "+15550101234";
const BASE = "https://api.linqapp.com/api/partner";
const CHATS_URL = `${BASE}/v3/chats`;
const MESSAGE_ID = "11111111-2222-4333-8444-555555555555";
const KEY = "event:abc:show_matches:1";
const LINQ_WORDS = "Attachment quota exceeded for partner acme, see the dashboard";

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

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: unknown;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const sentOk = () => json(201, { chat: { id: "chat-1", message: { id: MESSAGE_ID } } });

type Answer = (call: Call, nth: number) => Response | Promise<Response>;

/** A stand-in for Linq. By default a send succeeds. */
function fakeLinq(over: { send?: Answer } = {}) {
  const calls: Call[] = [];
  const counts = { send: 0 };
  const fn = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const call: Call = {
      method,
      url,
      headers: { ...(init?.headers as Record<string, string>) },
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      redirect: init?.redirect,
    };
    calls.push(call);
    if (method === "POST" && url === CHATS_URL) {
      counts.send += 1;
      return over.send ? over.send(call, counts.send) : sentOk();
    }
    throw new Error(`an unexpected request: ${method} ${url}`);
  }) as typeof fetch;
  return { fn, calls, counts };
}

function adapter(fetchFn: typeof fetch, timeoutMs?: number): LinqMessaging {
  return new LinqMessaging({
    apiKey: API_KEY,
    fromNumber: OUR_NUMBER,
    fetch: fetchFn,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

function message(media: OutboundMedia[]): OutboundMessage {
  return { to: BUYER_NUMBER, channel: "imessage", body: "Here they are.", media };
}

/** What a failed send threw, with a check that it gives nothing away. */
async function failure(work: Promise<unknown>): Promise<Error> {
  const error = await work.then(
    () => new Error("the send did not fail"),
    (thrown: unknown) => thrown as Error,
  );
  for (const secret of [API_KEY, LINQ_WORDS, "quota", "https://", "cdn."]) {
    expect(error.message).not.toContain(secret);
  }
  expect(JSON.stringify(error)).not.toContain(API_KEY);
  return error;
}

describe("a picture by address", () => {
  it("goes as a media part after the text, with nothing uploaded", async () => {
    const linq = fakeLinq();
    const result = await adapter(linq.fn).send(
      message([
        { url: "https://img.ambaron.test/p/a.jpg" },
        { url: "https://img.ambaron.test/p/b.png" },
      ]),
      KEY,
    );
    expect(result).toEqual({ providerRef: MESSAGE_ID });
    expect(linq.calls).toHaveLength(1);
    expect(linq.calls[0]?.body).toEqual({
      from: OUR_NUMBER,
      to: [BUYER_NUMBER],
      message: {
        parts: [
          { type: "text", value: "Here they are." },
          { type: "media", url: "https://img.ambaron.test/p/a.jpg" },
          { type: "media", url: "https://img.ambaron.test/p/b.png" },
        ],
        idempotency_key: KEY,
      },
    });
  });

  it("refuses an address that is not https, and more than forty, before anything is sent", async () => {
    const linq = fakeLinq();
    const plain = await failure(
      adapter(linq.fn).send(message([{ url: "http://img.ambaron.test/p/a.jpg" }]), KEY),
    );
    expect(plain).toBeInstanceOf(DefiniteFailure);
    const many = Array.from({ length: 41 }, (_, i) => ({
      url: `https://img.ambaron.test/${i}.jpg`,
    }));
    expect(await failure(adapter(linq.fn).send(message(many), KEY))).toBeInstanceOf(
      DefiniteFailure,
    );
    expect(linq.calls).toEqual([]);
    // Forty is allowed.
    await adapter(linq.fn).send(message(many.slice(0, 40)), KEY);
    expect(linq.calls).toHaveLength(1);
  });
});
