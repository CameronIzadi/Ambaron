// The Linq adapter's pre-upload of a picture given as bytes (POST /v3/attachments, then one PUT of
// the bytes to the presigned address Linq gives), written from Linq's published API contract as
// read on 2026-12-04. NEVER RUN against Linq. Nothing here reaches the network: every request
// goes to a fetch the test made.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PICTURES_NOT_SENT, picturesNote, picturesNotSentNote } from "../src/actions/outbox.js";
import { LinqMessaging } from "../src/channels/linq.js";
import { dropPictures, pictureTypeOf, withoutPictures } from "../src/channels/pictures.js";
import type { OutboundPart, PictureType } from "../src/channels/types.js";

// Made up for these tests. None of them is a real key, number or address.
const API_KEY = "linq-test-key-that-must-not-leak";
const OUR_NUMBER = "+15550109999";
const BUYER = "+15550101234";
const BASE = "https://api.linqapp.com/api/partner";
const CHATS_URL = `${BASE}/v3/chats`;
const UPLOADS_URL = `${BASE}/v3/attachments`;
const MESSAGE_ID = "11111111-2222-4333-8444-555555555555";
const TRACE = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";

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

/** The first bytes of each kind of file, padded to a small picture. */
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(60).fill(7)]);
const PNG = new Uint8Array([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  ...new Array(40).fill(1),
]);
const ascii = (text: string) => [...text].map((character) => character.charCodeAt(0));
const WEBP = new Uint8Array([
  ...ascii("RIFF"),
  0,
  0,
  0,
  0,
  ...ascii("WEBPVP8 "),
  ...new Array(30).fill(2),
]);
const HEIC = new Uint8Array([0, 0, 0, 24, ...ascii("ftypheic"), ...new Array(30).fill(3)]);
const AVIF = new Uint8Array([0, 0, 0, 24, ...ascii("ftypavif"), ...new Array(30).fill(3)]);

const attachmentId = (n: number) => `aaaaaaaa-bbbb-4ccc-8ddd-${String(n).padStart(12, "0")}`;

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: unknown;
}

type Answer = (call: Call, nth: number) => Response | Promise<Response>;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

/** Linq's answer to a pre-upload, for the picture the request names. */
function uploadAnswer(call: Call, nth: number, over: Record<string, unknown> = {}): Response {
  const asked = call.body as { content_type: string; size_bytes: number };
  return json(200, {
    attachment_id: attachmentId(nth),
    upload_url: `https://uploads.linq.test/attachments/${nth}?X-Amz-Signature=abc`,
    download_url: `https://cdn.linq.test/uploads/p/${nth}/photo.jpg`,
    http_method: "PUT",
    expires_at: "2026-12-04T12:15:00Z",
    required_headers: {
      "Content-Type": asked.content_type,
      "Content-Length": String(asked.size_bytes),
    },
    ...over,
  });
}

/** A stand-in for Linq and its upload address. By default every step works. */
function fakeLinq(over: { upload?: Answer; put?: Answer; send?: Answer } = {}) {
  const calls: Call[] = [];
  const counts = { upload: 0, put: 0, send: 0 };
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
    if (method === "POST" && url === UPLOADS_URL) {
      counts.upload += 1;
      return over.upload ? over.upload(call, counts.upload) : uploadAnswer(call, counts.upload);
    }
    if (method === "PUT" && url.startsWith("https://uploads.linq.test/")) {
      counts.put += 1;
      return over.put ? over.put(call, counts.put) : new Response(null, { status: 200 });
    }
    if (method === "POST" && url === CHATS_URL) {
      counts.send += 1;
      return over.send
        ? over.send(call, counts.send)
        : json(201, { chat: { id: "chat-1", message: { id: MESSAGE_ID } } });
    }
    throw new Error(`unexpected request ${method} ${url}`);
  }) as typeof fetch;
  return { fn, calls, counts };
}

function adapter(fetchFn: typeof fetch, prepareMs?: number): LinqMessaging {
  return new LinqMessaging({
    apiKey: API_KEY,
    fromNumber: OUR_NUMBER,
    fetch: fetchFn,
    ...(prepareMs ? { prepareMs } : {}),
  });
}

const picture = (
  bytes: Uint8Array,
  filename = "card-1.jpg",
  contentType: PictureType = "image/jpeg",
) => ({ type: "picture", bytes, contentType, filename }) as const;

const message = (parts: OutboundPart[]) => ({
  to: BUYER,
  channel: "imessage" as const,
  body: "for the record",
  parts,
});

/** The parts Linq was sent in the one message request. */
function sentParts(calls: Call[]): unknown[] {
  const sent = calls.find((call) => call.url === CHATS_URL);
  if (sent === undefined) {
    throw new Error("no message request was made");
  }
  return (sent.body as { message: { parts: unknown[] } }).message.parts;
}

describe("a picture's own bytes", () => {
  it("decide its type, whatever its name says", () => {
    expect(pictureTypeOf(JPEG)).toBe("image/jpeg");
    expect(pictureTypeOf(PNG)).toBe("image/png");
    expect(pictureTypeOf(new Uint8Array(ascii("GIF89a......")))).toBe("image/gif");
    expect(pictureTypeOf(HEIC)).toBe("image/heic");
    for (const other of [WEBP, AVIF, new Uint8Array(ascii("<svg></svg>")), new Uint8Array()]) {
      expect(pictureTypeOf(other)).toBeUndefined();
    }
  });

  it("leave a text's words whole when a picture is taken out", () => {
    const parts: OutboundPart[] = [
      { type: "text", value: "Here are two" },
      { type: "media", url: "https://p.test/1.jpg" },
      { type: "text", value: "Card one" },
      { type: "media", url: "https://p.test/2.jpg" },
      { type: "text", value: "Card two" },
    ];
    expect(dropPictures(parts, (_, index) => index !== 1)).toEqual([
      { type: "text", value: "Here are two\n\nCard one" },
      { type: "media", url: "https://p.test/2.jpg" },
      { type: "text", value: "Card two" },
    ]);
    expect(withoutPictures(parts)).toEqual([
      { type: "text", value: "Here are two\n\nCard one\n\nCard two" },
    ]);
  });
});

describe("a picture given as bytes", () => {
  it("is uploaded once and sent by its attachment id, in its place among the parts", async () => {
    const linq = fakeLinq();
    const sent = await adapter(linq.fn).send(
      message([picture(JPEG), { type: "text", value: "Card one" }]),
      "key-1",
    );
    expect(sent).toEqual({ providerRef: MESSAGE_ID });
    expect(linq.calls.map((call) => `${call.method} ${call.url.split("?")[0]}`)).toEqual([
      `POST ${UPLOADS_URL}`,
      "PUT https://uploads.linq.test/attachments/1",
      `POST ${CHATS_URL}`,
    ]);
    const [ask, put] = linq.calls;
    expect(ask?.body).toEqual({
      filename: "card-1.jpg",
      content_type: "image/jpeg",
      size_bytes: JPEG.byteLength,
    });
    expect(ask?.headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(ask?.redirect).toBe("error");
    // The presigned PUT carries the bytes and Linq's headers, and never our key.
    expect(put?.body).toBe(JPEG);
    expect(put?.headers).toEqual({ "Content-Type": "image/jpeg" });
    expect(JSON.stringify(put?.headers)).not.toContain(API_KEY);
    expect(put?.redirect).toBe("error");
    expect(sentParts(linq.calls)).toEqual([
      { type: "media", attachment_id: attachmentId(1) },
      { type: "text", value: "Card one" },
    ]);
  });

  it("is uploaded with the type its bytes say, and a name of our own when its name is not plain", async () => {
    const linq = fakeLinq();
    await adapter(linq.fn).send(
      message([picture(PNG, "../../etc/x", "image/jpeg"), { type: "text", value: "Card" }]),
      "key-1",
    );
    expect(linq.calls[0]?.body).toEqual({
      filename: "picture-1.jpg",
      content_type: "image/png",
      size_bytes: PNG.byteLength,
    });
  });

  it("is left out, never uploaded, when its bytes are WebP or nothing a provider takes", async () => {
    for (const bytes of [WEBP, AVIF, new Uint8Array(ascii("not a picture"))]) {
      const linq = fakeLinq();
      const sent = await adapter(linq.fn).send(
        message([{ type: "text", value: "Here" }, picture(bytes), { type: "text", value: "Card" }]),
        "key-1",
      );
      expect(linq.counts.upload).toBe(0);
      expect(sent.picturesNotSent).toEqual([{ cause: "not_a_type" }]);
      expect(sentParts(linq.calls)).toEqual([{ type: "text", value: "Here\n\nCard" }]);
    }
  });

  it("is left out when it is empty or larger than the cap", async () => {
    const linq = fakeLinq();
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set([0xff, 0xd8, 0xff]);
    const sent = await adapter(linq.fn).send(
      message([
        picture(big),
        { type: "text", value: "Card" },
        picture(new Uint8Array()),
        { type: "text", value: "Two" },
      ]),
      "key-1",
    );
    expect(linq.counts.upload).toBe(0);
    expect(sent.picturesNotSent).toEqual([{ cause: "too_large" }, { cause: "too_large" }]);
  });

  it("is left out with Linq's status, code and trace id when Linq refuses the upload", async () => {
    const linq = fakeLinq({
      upload: () =>
        json(400, {
          success: false,
          error: { status: 400, code: 1005, message: "Content type not allowed", doc_url: "x" },
          trace_id: TRACE,
        }),
    });
    const sent = await adapter(linq.fn).send(
      message([picture(JPEG), { type: "text", value: "Card" }]),
      "key-1",
    );
    expect(sent.picturesNotSent).toEqual([
      { cause: "upload_refused", status: 400, code: 1005, traceId: TRACE },
    ]);
    expect(linq.counts).toEqual({ upload: 1, put: 0, send: 1 });
    expect(JSON.stringify(sent)).not.toContain("Content type");
  });

  it("is left out as unknown, and never uploaded again, when the outcome is not clear", async () => {
    const answers: Answer[] = [
      () =>
        json(500, {
          success: false,
          error: { status: 500, code: 3001, message: "x", doc_url: "x" },
        }),
      () => {
        throw new TypeError("fetch failed");
      },
      () => new Response("<html>", { status: 200 }),
      (call, nth) => uploadAnswer(call, nth, { upload_url: "http://uploads.linq.test/1" }),
      (call, nth) => uploadAnswer(call, nth, { upload_url: "https://user:pw@uploads.linq.test/1" }),
      (call, nth) => uploadAnswer(call, nth, { attachment_id: "not-a-uuid" }),
      (call, nth) => uploadAnswer(call, nth, { http_method: "POST" }),
      // Headers that do not say what this picture is, or that this file does not send.
      (call, nth) => uploadAnswer(call, nth, { required_headers: { "Content-Type": "image/png" } }),
      (call, nth) => uploadAnswer(call, nth, { required_headers: { "Content-Length": "1" } }),
      (call, nth) => uploadAnswer(call, nth, { required_headers: { Authorization: "Bearer x" } }),
      (call, nth) => uploadAnswer(call, nth, { required_headers: { Host: "elsewhere.test" } }),
      // A refusal whose status does not agree with its body.
      () =>
        json(400, {
          success: false,
          error: { status: 401, code: 2004, message: "x", doc_url: "x" },
        }),
    ];
    for (const upload of answers) {
      const linq = fakeLinq({ upload });
      const sent = await adapter(linq.fn).send(
        message([picture(JPEG), { type: "text", value: "Card" }]),
        "key-1",
      );
      expect(sent.picturesNotSent?.[0]?.cause).toBe("upload_unknown");
      expect(linq.counts).toEqual({ upload: 1, put: 0, send: 1 });
      expect(sentParts(linq.calls)).toEqual([{ type: "text", value: "Card" }]);
    }
  });

  it("is left out when the PUT of its bytes is refused or its outcome is not clear, and not put again", async () => {
    for (const [put, cause, status] of [
      [() => new Response("AccessDenied", { status: 403 }), "upload_refused", 403],
      [() => new Response(null, { status: 503 }), "upload_unknown", 503],
      [
        () => {
          throw new TypeError("socket hang up");
        },
        "upload_unknown",
        undefined,
      ],
    ] as const) {
      const linq = fakeLinq({ put });
      const sent = await adapter(linq.fn).send(
        message([picture(JPEG), { type: "text", value: "Card" }]),
        "key-1",
      );
      expect(sent.picturesNotSent).toEqual([{ cause, ...(status ? { status } : {}) }]);
      expect(linq.counts).toEqual({ upload: 1, put: 1, send: 1 });
    }
  });

  it("keeps the pictures that worked when one is left out, and uploads them side by side", async () => {
    let waiting = 0;
    let most = 0;
    const linq = fakeLinq({
      upload: async (call, nth) => {
        waiting += 1;
        most = Math.max(most, waiting);
        await new Promise((resolve) => setTimeout(resolve, 5));
        waiting -= 1;
        return nth === 2 ? json(500, {}) : uploadAnswer(call, nth);
      },
    });
    const sent = await adapter(linq.fn).send(
      message([
        picture(JPEG, "a.jpg"),
        { type: "text", value: "One" },
        picture(JPEG, "b.jpg"),
        { type: "text", value: "Two" },
        picture(PNG, "c.png", "image/png"),
        { type: "text", value: "Three" },
      ]),
      "key-1",
    );
    expect(most).toBe(3);
    expect(sent.picturesNotSent).toEqual([{ cause: "upload_unknown", status: 500 }]);
    const parts = sentParts(linq.calls) as { attachment_id?: string; value?: string }[];
    expect(parts.map((part) => part.value ?? "picture")).toEqual([
      "picture",
      "One\n\nTwo",
      "picture",
      "Three",
    ]);
  });

  it("is left out as not ready in time when the preparation's limit passes, and the text still goes", async () => {
    const linq = fakeLinq({
      upload: (_, nth) => (nth === 1 ? new Promise<Response>(() => {}) : json(500, {})),
    });
    const started = performance.now();
    const sent = await adapter(linq.fn, 40).send(
      message([picture(JPEG), { type: "text", value: "Card" }]),
      "key-1",
    );
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(sent).toEqual({ providerRef: MESSAGE_ID, picturesNotSent: [{ cause: "timed_out" }] });
    expect(linq.counts).toEqual({ upload: 1, put: 0, send: 1 });
  });

  it("still lets the text's words go alone when Linq refuses the uploaded pictures", async () => {
    const linq = fakeLinq({
      send: (_, nth) =>
        nth === 1
          ? json(400, {
              success: false,
              error: { status: 400, code: 1005, message: "x", doc_url: "x" },
            })
          : json(201, { chat: { id: "chat-1", message: { id: MESSAGE_ID } } }),
    });
    const sent = await adapter(linq.fn).send(
      message([picture(JPEG), { type: "text", value: "Card" }]),
      "key-1",
    );
    expect(sent.picturesLeftOut).toEqual({ status: 400, code: 1005 });
    expect(linq.counts).toEqual({ upload: 1, put: 1, send: 2 });
    const second = linq.calls.at(-1)?.body as {
      message: { parts: unknown[]; idempotency_key: string };
    };
    expect(second.message).toEqual({
      parts: [{ type: "text", value: "Card" }],
      idempotency_key: "key-1:without-pictures",
    });
  });

  it("is refused before anything is sent on the one text that answers an opt-out", async () => {
    const linq = fakeLinq();
    await expect(
      adapter(linq.fn).send(
        { ...message([picture(JPEG), { type: "text", value: "Stopped" }]), confirmsOptOut: true },
        "key-1",
      ),
    ).rejects.toThrow("may not carry a picture");
    expect(linq.calls).toHaveLength(0);
  });
});

describe("a picture by address with no source (PHOTO_DELIVERY=link)", () => {
  it("goes to Linq as its address in exactly today's request, and nothing is uploaded", async () => {
    const linq = fakeLinq();
    await adapter(linq.fn).send(
      message([
        { type: "text", value: "Here" },
        { type: "media", url: "https://photos.test/car.jpg" },
        { type: "text", value: "Card" },
      ]),
      "key-1",
    );
    expect(linq.calls).toHaveLength(1);
    expect(linq.calls[0]?.body).toEqual({
      from: OUR_NUMBER,
      to: [BUYER],
      message: {
        parts: [
          { type: "text", value: "Here" },
          { type: "media", url: "https://photos.test/car.jpg" },
          { type: "text", value: "Card" },
        ],
        idempotency_key: "key-1",
      },
    });
  });
});

describe("the note of a text with pictures left out", () => {
  it("names each cause in fixed words with its host and numbers, and nothing else", () => {
    const note = picturesNotSentNote([
      { cause: "host_refused", host: "vehicle-images.dealer.test", status: 403 },
      { cause: "upload_refused", status: 400, code: 1005, traceId: TRACE },
      { cause: "timed_out" },
      // Anything but a host name, and any trace id not in Linq's shape, is dropped.
      { cause: "not_a_type", host: "https://evil.test/x?y", traceId: "Bearer_x" },
    ]);
    expect(note).toBe(
      `${PICTURES_NOT_SENT}: vehicle-images.dealer.test: refused by its host (HTTP 403); its upload was refused (HTTP 400, code 1005, trace ${TRACE}); not ready in time; not a picture type the texting provider takes`,
    );
  });

  it("puts both notes together when pictures were left out and then the rest refused", () => {
    expect(
      picturesNote({
        picturesNotSent: [{ cause: "too_large" }],
        picturesLeftOut: { status: 400, code: 1005 },
      }),
    ).toBe(
      `${PICTURES_NOT_SENT}: too large. sent without its pictures, which the texting provider refused; the words went out alone (HTTP 400, code 1005)`,
    );
    expect(picturesNote({})).toBeUndefined();
    expect(picturesNote({ picturesNotSent: [] })).toBeUndefined();
  });
});
