// The Linq adapter's send side for pictures: a picture by address, and the second request with
// the words alone after Linq refuses a text's pictures. Written from Linq's documentation as a
// research helper read it on 2026-11-15 and as it was read again on 2026-11-29. On 2026-11-29 one
// text with pictures by address went through this code and Linq refused it whole (HTTP 400,
// code 1005); no text with a picture has been delivered by it, and the second request has never
// met the live service. Also the one request that may ask Linq to override a buyer's opt-out, and
// Linq's refusal of a send to a buyer who opted out (HTTP 403, code 2024), written from Linq's
// documentation as the build's lead read it on 2026-11-30; neither has met the live service.
// Nothing here reaches the network: every request goes to a fetch the test made.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { LinqMessaging } from "../src/channels/linq.js";
import {
  DefiniteFailure,
  type OutboundMedia,
  type OutboundMessage,
  RecipientOptedOut,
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

/** Linq's whole error body, as its error pages give it, with words that must never be kept. */
function refused(status: number, code: number): Response {
  return json(status, {
    success: false,
    error: { status, code, message: LINQ_WORDS, doc_url: "https://docs.linqapp.com/error/" },
  });
}

/**
 * A complete refusal with code 1005 that also names a message in the form a send that worked
 * gives: the message it names may be queued, so this is never a refusal.
 */
function refusedNamingMessage(): Response {
  return json(400, {
    success: false,
    error: { status: 400, code: 1005, message: LINQ_WORDS, doc_url: "https://docs.linqapp.com/" },
    chat: { id: "chat-1", message: { id: MESSAGE_ID } },
  });
}

/** Three cards, each a photo and then its words, as the outbox builds them. */
const CARDS: OutboundMessage = {
  to: BUYER_NUMBER,
  channel: "imessage",
  body: "for the record",
  parts: [
    { type: "media", url: "https://dealer-a.example/crv.jpg" },
    { type: "text", value: "2022 Honda CR-V EX" },
    { type: "media", url: "https://dealer-b.example/rav4.webp" },
    { type: "text", value: "2023 Toyota RAV4 XLE" },
    { type: "media", url: "https://dealer-c.example/cx5.jpg" },
    { type: "text", value: "2024 Mazda CX-5\n\nWant a closer look?" },
  ],
};

const WORDS_ONLY_KEY = `${KEY}:without-pictures`;

/** The `message` of a request's body. */
const messageOf = (call: Call | undefined) =>
  (call?.body as { message?: { idempotency_key?: string; parts?: unknown[] } } | undefined)
    ?.message;

/** A Linq that refuses every message with a picture in it, and answers words alone with `then`. */
function refusesPictures(status: number, code: number, then: Answer = () => sentOk()) {
  return fakeLinq({
    send: (call, nth) => {
      const parts = (call.body as { message: { parts: { type: string }[] } }).message.parts;
      return parts.some((part) => part.type === "media") ? refused(status, code) : then(call, nth);
    },
  });
}

describe("a text whose pictures Linq refuses", () => {
  it.each([1004, 1005, 5004, 5005, 5006, 5007])(
    "is sent once more as its words alone after code %i, under its own key",
    async (code) => {
      const linq = refusesPictures(400, code);
      const result = await adapter(linq.fn).send(CARDS, KEY);
      expect(result).toEqual({ providerRef: MESSAGE_ID, picturesLeftOut: { status: 400, code } });
      expect(linq.calls).toHaveLength(2);
      expect(messageOf(linq.calls[0])).toEqual({
        parts: CARDS.parts,
        idempotency_key: KEY,
      });
      // The words only, in order, joined into one text part: Linq takes no two in a row.
      expect(linq.calls[1]?.body).toEqual({
        from: OUR_NUMBER,
        to: [BUYER_NUMBER],
        message: {
          parts: [
            {
              type: "text",
              value:
                "2022 Honda CR-V EX\n\n2023 Toyota RAV4 XLE\n\n2024 Mazda CX-5\n\nWant a closer look?",
            },
          ],
          idempotency_key: WORDS_ONLY_KEY,
        },
      });
    },
  );

  it("sends the body alone for a text without parts", async () => {
    const linq = refusesPictures(400, 1005);
    const result = await adapter(linq.fn).send(
      message([{ url: "https://img.ambaron.test/p/a.webp" }]),
      KEY,
    );
    expect(result.picturesLeftOut).toEqual({ status: 400, code: 1005 });
    expect(linq.calls).toHaveLength(2);
    expect(messageOf(linq.calls[1])).toEqual({
      parts: [{ type: "text", value: "Here they are." }],
      idempotency_key: WORDS_ONLY_KEY,
    });
  });

  it.each([
    ["a bad token", 401, 2004],
    ["a missing field", 400, 1001],
    ["a buyer who asked to stop", 403, 2024],
    ["a rate limit", 429, 1007],
  ])("makes no second request after %s", async (_what, status, code) => {
    const linq = refusesPictures(status, code);
    const error = await failure(adapter(linq.fn).send(CARDS, KEY));
    expect(error).toBeInstanceOf(DefiniteFailure);
    expect(error.message).toContain(`Linq code ${code}`);
    expect(error instanceof RecipientOptedOut).toBe(code === 2024);
    expect(linq.calls).toHaveLength(1);
  });

  it.each([
    ["a 500", () => json(500, { success: false })],
    ["a 400 that is not Linq's whole error body", () => json(400, { error: { code: 1005 } })],
    [
      "a 400 whose body says another status",
      () =>
        json(400, {
          success: false,
          error: { status: 422, code: 1005, message: LINQ_WORDS, doc_url: "d" },
        }),
    ],
    ["a failure on the way", () => Promise.reject(new Error("socket hang up"))],
    ["a whole refusal that also names a message", () => refusedNamingMessage()],
  ] as [string, Answer][])(
    "makes no second request after an unknown outcome: %s",
    async (_what, answer) => {
      const linq = fakeLinq({ send: answer });
      const error = await failure(adapter(linq.fn).send(CARDS, KEY));
      expect(error).not.toBeInstanceOf(DefiniteFailure);
      expect(linq.calls).toHaveLength(1);
    },
  );

  it("makes no second request when Linq does not answer in time", async () => {
    const linq = fakeLinq({ send: () => new Promise<Response>(() => {}) });
    const error = await failure(adapter(linq.fn, 20).send(CARDS, KEY));
    expect(error).not.toBeInstanceOf(DefiniteFailure);
    expect(error.message).toContain("did not answer in time");
    expect(linq.calls).toHaveLength(1);
  });

  it("makes no second request for a text with no pictures", async () => {
    const linq = fakeLinq({ send: () => refused(400, 1005) });
    const words: OutboundMessage = {
      to: BUYER_NUMBER,
      channel: "imessage",
      body: "x",
      parts: [{ type: "text", value: "A car, and no photo" }],
    };
    expect(await failure(adapter(linq.fn).send(words, KEY))).toBeInstanceOf(DefiniteFailure);
    expect(await failure(adapter(linq.fn).send(message([]), KEY))).toBeInstanceOf(DefiniteFailure);
    expect(linq.calls).toHaveLength(2);
  });

  it("makes no second request when the longer key would pass Linq's limit", async () => {
    const longest = "k".repeat(255 - ":without-pictures".length);
    const fits = refusesPictures(400, 1005);
    await adapter(fits.fn).send(CARDS, longest);
    expect(fits.calls).toHaveLength(2);
    expect(messageOf(fits.calls[1])?.idempotency_key).toHaveLength(255);

    const tooLong = refusesPictures(400, 1005);
    const error = await failure(adapter(tooLong.fn).send(CARDS, `${longest}k`));
    expect(error).toBeInstanceOf(DefiniteFailure);
    expect(error.message).toContain("Linq code 1005");
    expect(tooLong.calls).toHaveLength(1);
  });

  it("refuses before sending a text whose words, joined without its pictures, would pass the limit on length", async () => {
    const around = (each: number): OutboundMessage => ({
      ...CARDS,
      parts: [
        { type: "text", value: "w".repeat(each) },
        { type: "media", url: "https://dealer-a.example/crv.jpg" },
        { type: "text", value: "w".repeat(each) },
      ],
    });
    // 10,000 characters in two parts would pass on their own; joined by a blank line, as a
    // picture left out joins them, they are 10,002, so the text is refused and nothing is sent.
    const over = refusesPictures(400, 1005);
    const error = await failure(adapter(over.fn).send(around(5_000), KEY));
    expect(error).toBeInstanceOf(DefiniteFailure);
    expect(error.message).toBe(
      "not sent to Linq: the text's words, joined without its pictures, are longer than 10,000 characters",
    );
    expect(over.calls).toHaveLength(0);

    // 9,998 characters joined by a blank line are exactly 10,000: the text goes, and after Linq
    // refuses its picture the words go alone.
    const fits = refusesPictures(400, 1005);
    const sent = await adapter(fits.fn).send(around(4_999), KEY);
    expect(sent.picturesLeftOut).toEqual({ status: 400, code: 1005 });
    expect(fits.calls).toHaveLength(2);
    expect(messageOf(fits.calls[1])?.parts).toEqual([
      { type: "text", value: `${"w".repeat(4_999)}\n\n${"w".repeat(4_999)}` },
    ]);
  });

  it("reports a refusal of the second request as that refusal, and makes no third", async () => {
    for (const [status, code] of [
      [403, 2024],
      [400, 1005],
    ] as const) {
      const linq = refusesPictures(400, 5007, () => refused(status, code));
      const error = await failure(adapter(linq.fn).send(CARDS, KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error.message).toContain(`HTTP ${status}, Linq code ${code}`);
      expect(linq.calls).toHaveLength(2);
    }
  });

  it("reports an unknown outcome of the second request as unknown", async () => {
    for (const then of [
      () => json(503, {}),
      () => Promise.reject(new Error("socket hang up")),
      () => refusedNamingMessage(),
    ] as Answer[]) {
      const linq = refusesPictures(400, 1005, then);
      const error = await failure(adapter(linq.fn).send(CARDS, KEY));
      expect(error).not.toBeInstanceOf(DefiniteFailure);
      expect(linq.calls).toHaveLength(2);
    }
  });

  it.each([
    ["one millisecond before the limit", 54_999, 2],
    ["at the limit", 55_000, 1],
    ["past the limit", 70_000, 1],
  ])("reads the clock before the second request: a refusal read %s", async (_when, at, posts) => {
    // The timer of 55 seconds never fires in this test: only the clock says the time is up,
    // as when a late event loop runs this before the timer.
    let clock = 1_000;
    const linq = refusesPictures(400, 1005);
    const timed = new LinqMessaging({
      apiKey: API_KEY,
      fromNumber: OUR_NUMBER,
      fetch: ((input: unknown, init?: RequestInit) => {
        // The first answer arrives `at` milliseconds after the send started.
        if (linq.calls.length === 0) {
          clock = 1_000 + at;
        }
        return linq.fn(input as string, init);
      }) as typeof fetch,
      now: () => clock,
    });
    const sent = timed.send(CARDS, KEY);
    if (posts === 2) {
      expect((await sent).picturesLeftOut).toEqual({ status: 400, code: 1005 });
    } else {
      const error = await failure(sent);
      // The first refusal stands: nothing went out.
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error.message).toContain("Linq code 1005");
    }
    expect(linq.calls).toHaveLength(posts);
  });

  it("gives the whole send one limit on time: a second request is cut off at the first's deadline", async () => {
    vi.useFakeTimers();
    try {
      const linq = fakeLinq({
        send: async (_call, nth) => {
          if (nth === 1) {
            // The refusal takes 40 of the 60 milliseconds allowed.
            await new Promise((resolve) => setTimeout(resolve, 40));
            return refused(400, 1005);
          }
          return new Promise<Response>(() => {});
        },
      });
      const timed = new LinqMessaging({
        apiKey: API_KEY,
        fromNumber: OUR_NUMBER,
        fetch: linq.fn,
        timeoutMs: 60,
        now: () => Date.now(),
      });
      let settled: unknown;
      const sent = timed.send(CARDS, KEY).then(
        () => "sent",
        (error: unknown) => error,
      );
      void sent.then((outcome) => {
        settled = outcome;
      });
      await vi.advanceTimersByTimeAsync(40);
      expect(linq.calls).toHaveLength(2);
      // A limit started again for the second request would run to 100 milliseconds.
      await vi.advanceTimersByTimeAsync(19);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBeInstanceOf(Error);
      expect(settled).not.toBeInstanceOf(DefiniteFailure);
      expect((settled as Error).message).toContain("did not answer in time");
    } finally {
      vi.useRealTimers();
    }
  });
});

/** The confirmation of a buyer's opt-out, as the outbox hands it over: words alone. */
const CONFIRMATION: OutboundMessage = {
  to: BUYER_NUMBER,
  channel: "imessage",
  body: "Done. I won't text you first anymore.",
  confirmsOptOut: true,
};

describe("the opt-out override and a refusal because the buyer opted out", () => {
  it("asks Linq to override the opt-out at the top of the one request that confirms it", async () => {
    const linq = fakeLinq();
    expect(await adapter(linq.fn).send(CONFIRMATION, KEY)).toEqual({ providerRef: MESSAGE_ID });
    expect(linq.calls).toHaveLength(1);
    expect(linq.calls[0]?.body).toEqual({
      from: OUR_NUMBER,
      to: [BUYER_NUMBER],
      override_optout: true,
      message: {
        parts: [{ type: "text", value: "Done. I won't text you first anymore." }],
        idempotency_key: KEY,
      },
    });
  });

  it("never asks for the override on any other text", async () => {
    const linq = fakeLinq();
    const { confirmsOptOut: _left, ...plain } = CONFIRMATION;
    await adapter(linq.fn).send(plain, KEY);
    await adapter(linq.fn).send(CARDS, KEY);
    await adapter(linq.fn).send(message([{ url: "https://img.ambaron.test/p/a.jpg" }]), KEY);
    expect(linq.calls).toHaveLength(3);
    for (const sent of linq.calls) {
      expect(sent.body as object).not.toHaveProperty("override_optout");
    }
  });

  it("refuses before sending a confirmation that carries a picture, so no second request can follow it", async () => {
    const linq = fakeLinq();
    for (const withPicture of [
      { ...CONFIRMATION, media: [{ url: "https://img.ambaron.test/p/a.jpg" }] },
      { ...CARDS, confirmsOptOut: true as const },
    ]) {
      const error = await failure(adapter(linq.fn).send(withPicture, KEY));
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error.message).toContain("may not carry a picture");
    }
    expect(linq.calls).toEqual([]);
  });

  it("reads 403 with code 2024 as the buyer's opt-out, final for the send, with or without the override", async () => {
    for (const sent of [CONFIRMATION, CARDS, message([])]) {
      const linq = fakeLinq({ send: () => refused(403, 2024) });
      const error = await failure(adapter(linq.fn).send(sent, KEY));
      expect(error).toBeInstanceOf(RecipientOptedOut);
      expect(error).toBeInstanceOf(DefiniteFailure);
      expect(error).toMatchObject({ status: 403, code: 2024 });
      expect(error.message).toBe(
        "Linq refused the text and nothing was queued: HTTP 403, Linq code 2024",
      );
      // One request: no words alone after it, and no override asked for a second time.
      expect(linq.calls).toHaveLength(1);
    }
  });

  it("does not take code 2024 under another status for the buyer's opt-out", async () => {
    const linq = fakeLinq({ send: () => refused(400, 2024) });
    const error = await failure(adapter(linq.fn).send(CONFIRMATION, KEY));
    // 2024 is documented under 403 only, so this is not a clear refusal at all.
    expect(error).not.toBeInstanceOf(DefiniteFailure);
    expect(linq.calls).toHaveLength(1);
  });
});
