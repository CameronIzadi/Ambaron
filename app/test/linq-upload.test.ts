// The Linq adapter's pre-upload of a picture given as bytes (POST /v3/attachments, then one PUT of
// the bytes to the presigned address Linq gives), written from Linq's published API contract as
// read on 2026-12-04. NEVER RUN against Linq. Nothing here reaches the network: every request
// goes to a fetch the test made.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PICTURES_NOT_SENT, picturesNote, picturesNotSentNote } from "../src/actions/outbox.js";
import { LINQ_MAY_STILL_ARRIVE, LinqMessaging, readLinqEvent } from "../src/channels/linq.js";
import { dropPictures, pictureTypeOf, withoutPictures } from "../src/channels/pictures.js";
import {
  DefiniteFailure,
  type OutboundPart,
  type PictureSource,
  type PictureType,
  uploadsOf,
} from "../src/channels/types.js";
import type { ResolvedAddress, SiteFetch, SiteLookup } from "../src/dealers/site-net.js";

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
  /** The checked address a PUT was made to. */
  pinned?: ResolvedAddress;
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

/** The one public address the test's upload host has, unless a test names others. */
const UPLOAD_ADDRESS: ResolvedAddress = { address: "93.184.215.14", family: 4 };

/**
 * A stand-in for Linq and its upload host. By default every step works. The PUT goes through the
 * checked path's own lookup and transport (src/dealers/site-net.ts), which the stand-in answers.
 */
function fakeLinq(
  over: { upload?: Answer; put?: Answer; send?: Answer; remove?: Answer; lookup?: SiteLookup } = {},
) {
  const calls: Call[] = [];
  const counts = { upload: 0, put: 0, send: 0, remove: 0, released: 0, bodyRead: 0 };
  const looked: string[] = [];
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
    if (method === "POST" && url === CHATS_URL) {
      counts.send += 1;
      return over.send
        ? over.send(call, counts.send)
        : json(201, { chat: { id: "chat-1", message: { id: MESSAGE_ID } } });
    }
    if (method === "DELETE" && url.startsWith(`${UPLOADS_URL}/`)) {
      counts.remove += 1;
      return over.remove ? over.remove(call, counts.remove) : new Response(null, { status: 204 });
    }
    throw new Error(`unexpected request ${method} ${url}`);
  }) as typeof fetch;
  const lookup: SiteLookup = async (hostname) => {
    looked.push(hostname);
    if (over.lookup) {
      return over.lookup(hostname);
    }
    if (hostname !== "uploads.linq.test") {
      throw new Error("ENOTFOUND");
    }
    return [UPLOAD_ADDRESS];
  };
  const put: SiteFetch = async (url, init, pinned) => {
    const call: Call = {
      method: init.method ?? "GET",
      url,
      headers: { ...init.headers },
      body: init.body,
      redirect: undefined,
      pinned,
    };
    calls.push(call);
    if (call.method !== "PUT" || !url.startsWith("https://uploads.linq.test/")) {
      throw new Error(`unexpected request ${call.method} ${url}`);
    }
    counts.put += 1;
    const response = over.put
      ? await over.put(call, counts.put)
      : new Response(null, { status: 200 });
    return {
      status: response.status,
      headers: response.headers,
      body: {
        async *[Symbol.asyncIterator]() {
          counts.bodyRead += 1;
          yield new Uint8Array(await response.arrayBuffer());
        },
      },
      release: async () => {
        counts.released += 1;
      },
    };
  };
  return { fn, calls, counts, looked, lookup, put };
}

function adapter(linq: ReturnType<typeof fakeLinq>, prepareMs?: number): LinqMessaging {
  return new LinqMessaging({
    apiKey: API_KEY,
    fromNumber: OUR_NUMBER,
    fetch: linq.fn,
    uploadLookup: linq.lookup,
    uploadFetch: linq.put,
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
    const sent = await adapter(linq).send(
      message([picture(JPEG), { type: "text", value: "Card one" }]),
      "key-1",
    );
    // The picture went out in the request Linq took, so it is kept until the text is settled.
    expect(sent).toEqual({
      providerRef: MESSAGE_ID,
      uploads: { used: [attachmentId(1)], unused: [] },
    });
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
    // It goes through the checked path, to the address its host's name was checked at, and none
    // of its answer's body is read.
    expect(linq.looked).toEqual(["uploads.linq.test"]);
    expect(put?.pinned).toEqual(UPLOAD_ADDRESS);
    expect(linq.counts.bodyRead).toBe(0);
    expect(linq.counts.released).toBe(1);
    expect(sentParts(linq.calls)).toEqual([
      { type: "media", attachment_id: attachmentId(1) },
      { type: "text", value: "Card one" },
    ]);
  });

  it("is uploaded with the type its bytes say, and a name of our own when its name is not plain", async () => {
    const linq = fakeLinq();
    await adapter(linq).send(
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
      const sent = await adapter(linq).send(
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
    const sent = await adapter(linq).send(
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
    const sent = await adapter(linq).send(
      message([picture(JPEG), { type: "text", value: "Card" }]),
      "key-1",
    );
    expect(sent.picturesNotSent).toEqual([
      { cause: "upload_refused", status: 400, code: 1005, traceId: TRACE },
    ]);
    expect(linq.counts).toMatchObject({ upload: 1, put: 0, send: 1 });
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
      const sent = await adapter(linq).send(
        message([picture(JPEG), { type: "text", value: "Card" }]),
        "key-1",
      );
      expect(sent.picturesNotSent?.[0]?.cause).toBe("upload_unknown");
      expect(linq.counts).toMatchObject({ upload: 1, put: 0, send: 1 });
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
      const sent = await adapter(linq).send(
        message([picture(JPEG), { type: "text", value: "Card" }]),
        "key-1",
      );
      expect(sent.picturesNotSent).toEqual([{ cause, ...(status ? { status } : {}) }]);
      expect(linq.counts).toMatchObject({ upload: 1, put: 1, send: 1, bodyRead: 0 });
    }
  });

  it("is never PUT to an address that is not held to the public web, and is left out as unknown", async () => {
    const elsewhere =
      (url: string): Answer =>
      (call, nth) =>
        uploadAnswer(call, nth, { upload_url: url });
    const cases: { upload?: Answer; lookup?: SiteLookup }[] = [
      // A port, a number for a host, a name inside a network.
      { upload: elsewhere("https://uploads.linq.test:8443/1?X-Amz-Signature=abc") },
      { upload: elsewhere("https://93.184.215.14/1") },
      { upload: elsewhere("https://localhost/1") },
      { upload: elsewhere("https://uploads.internal/1") },
      { upload: elsewhere("https://uploads/1") },
      // A name that leads to an inner address, to one among public ones, or to nothing.
      { lookup: async () => [{ address: "10.0.0.7", family: 4 }] },
      { lookup: async () => [UPLOAD_ADDRESS, { address: "169.254.169.254", family: 4 }] },
      { lookup: async () => [{ address: "::ffff:93.184.215.14", family: 6 }] },
      { lookup: async () => [] },
      {
        lookup: async () => {
          throw new Error("ENOTFOUND");
        },
      },
    ];
    for (const over of cases) {
      const linq = fakeLinq(over);
      const sent = await adapter(linq).send(
        message([picture(JPEG), { type: "text", value: "Card" }]),
        "key-1",
      );
      expect(sent.picturesNotSent?.map((left) => left.cause)).toEqual(["upload_unknown"]);
      expect(linq.counts).toMatchObject({ upload: 1, put: 0, send: 1 });
      expect(sentParts(linq.calls)).toEqual([{ type: "text", value: "Card" }]);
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
    const sent = await adapter(linq).send(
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

  it("is worked on three at a time, and a text prepares at most ten pictures", async () => {
    let waiting = 0;
    let most = 0;
    const linq = fakeLinq({
      upload: async (call, nth) => {
        waiting += 1;
        most = Math.max(most, waiting);
        await new Promise((resolve) => setTimeout(resolve, 3));
        waiting -= 1;
        return uploadAnswer(call, nth);
      },
    });
    const parts: OutboundPart[] = [];
    for (let n = 1; n <= 12; n += 1) {
      parts.push(picture(JPEG, `p${n}.jpg`), { type: "text", value: `Card ${n}` });
    }
    const sent = await adapter(linq).send(message(parts), "key-1");
    expect(most).toBe(3);
    expect(linq.counts).toMatchObject({ upload: 10, put: 10, send: 1 });
    expect(sent.picturesNotSent).toEqual([{ cause: "too_many" }, { cause: "too_many" }]);
    const wire = sentParts(linq.calls) as { attachment_id?: string; value?: string }[];
    expect(wire.filter((part) => part.attachment_id !== undefined)).toHaveLength(10);
    expect(wire.at(-1)).toEqual({ type: "text", value: "Card 10\n\nCard 11\n\nCard 12" });
  });

  it("reads Linq's answer to a pre-upload only up to a small cap, and never a compressed one", async () => {
    const big = JSON.stringify({ padding: "x".repeat(20_000) });
    const answers: Answer[] = [
      // Too long, said or not.
      () => new Response(big, { status: 200, headers: { "content-length": String(big.length) } }),
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(big));
              controller.close();
            },
          }),
          { status: 200 },
        ),
      // A refusal too long to read is not a refusal.
      () =>
        new Response(
          JSON.stringify({
            success: false,
            error: { status: 400, code: 1005, message: "x".repeat(20_000), doc_url: "x" },
          }),
          { status: 400 },
        ),
      // Compressed, whatever it holds.
      (call, nth) => {
        const plain = uploadAnswer(call, nth);
        return new Response(plain.body, { status: 200, headers: { "content-encoding": "gzip" } });
      },
    ];
    for (const upload of answers) {
      const linq = fakeLinq({ upload });
      const sent = await adapter(linq).send(
        message([picture(JPEG), { type: "text", value: "Card" }]),
        "key-1",
      );
      expect(sent.picturesNotSent?.map((left) => left.cause)).toEqual(["upload_unknown"]);
      expect(linq.counts).toMatchObject({ upload: 1, put: 0, send: 1 });
      expect(linq.calls[0]?.headers["Accept-Encoding"]).toBe("identity");
    }
  });

  it("is left out as not ready in time when the preparation's limit passes, and the text still goes", async () => {
    const linq = fakeLinq({
      upload: (_, nth) => (nth === 1 ? new Promise<Response>(() => {}) : json(500, {})),
    });
    const started = performance.now();
    const sent = await adapter(linq, 40).send(
      message([picture(JPEG), { type: "text", value: "Card" }]),
      "key-1",
    );
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(sent).toEqual({ providerRef: MESSAGE_ID, picturesNotSent: [{ cause: "timed_out" }] });
    expect(linq.counts).toMatchObject({ upload: 1, put: 0, send: 1 });
  });

  it("makes no text request once the send's time limit has passed while its pictures were prepared", async () => {
    let clock = 0;
    const linq = fakeLinq({
      upload: (call, nth) => {
        // A late event loop: the monotonic clock has gone past the send's limit of 55 seconds,
        // though the timer has not run.
        clock = 55_000;
        return uploadAnswer(call, nth);
      },
    });
    const sending = new LinqMessaging({
      apiKey: API_KEY,
      fromNumber: OUR_NUMBER,
      fetch: linq.fn,
      uploadLookup: linq.lookup,
      uploadFetch: linq.put,
      now: () => clock,
    }).send(message([picture(JPEG), { type: "text", value: "Card" }]), "key-1");
    await expect(sending).rejects.toThrow(
      "not sent to Linq: the send's time limit passed before the text's request was made",
    );
    await expect(sending).rejects.toBeInstanceOf(DefiniteFailure);
    expect(linq.counts).toMatchObject({ upload: 1, put: 1, send: 0 });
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
    const sent = await adapter(linq).send(
      message([picture(JPEG), { type: "text", value: "Card" }]),
      "key-1",
    );
    expect(sent.picturesLeftOut).toEqual({ status: 400, code: 1005 });
    expect(linq.counts).toMatchObject({ upload: 1, put: 1, send: 2 });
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
      adapter(linq).send(
        { ...message([picture(JPEG), { type: "text", value: "Stopped" }]), confirmsOptOut: true },
        "key-1",
      ),
    ).rejects.toThrow("may not carry a picture");
    expect(linq.calls).toHaveLength(0);
  });
});

describe("a picture by address read by a source (PHOTO_DELIVERY=upload)", () => {
  /** A source that answers every address from the table, and counts what it was asked. */
  function sourceOf(photos: Record<string, Uint8Array | undefined>) {
    const asked: string[] = [];
    const pictures: PictureSource = {
      bytesOf: async (url) => {
        asked.push(url);
        const bytes = photos[url];
        return bytes
          ? { ok: true, bytes, contentType: "image/jpeg" }
          : { ok: false, leftOut: { cause: "host_refused", status: 403 } };
      },
    };
    return { asked, pictures };
  }

  it("fetches and uploads an address that two cards name once, and both share its attachment", async () => {
    const linq = fakeLinq();
    const photos = sourceOf({ "https://photos.dealer.test/a.jpg": JPEG });
    const sent = await new LinqMessaging({
      apiKey: API_KEY,
      fromNumber: OUR_NUMBER,
      fetch: linq.fn,
      uploadLookup: linq.lookup,
      uploadFetch: linq.put,
      pictures: photos.pictures,
    }).send(
      message([
        { type: "media", url: "https://photos.dealer.test/a.jpg" },
        { type: "text", value: "Card one" },
        { type: "media", url: "https://photos.dealer.test/a.jpg" },
        { type: "text", value: "Card two" },
      ]),
      "key-1",
    );
    // One attachment, used by both cards, listed once.
    expect(sent).toEqual({
      providerRef: MESSAGE_ID,
      uploads: { used: [attachmentId(1)], unused: [] },
    });
    expect(photos.asked).toEqual(["https://photos.dealer.test/a.jpg"]);
    expect(linq.counts).toMatchObject({ upload: 1, put: 1, send: 1 });
    expect(sentParts(linq.calls)).toEqual([
      { type: "media", attachment_id: attachmentId(1) },
      { type: "text", value: "Card one" },
      { type: "media", attachment_id: attachmentId(1) },
      { type: "text", value: "Card two" },
    ]);
  });

  it("reports an address that two cards name once when it is left out", async () => {
    const linq = fakeLinq();
    const photos = sourceOf({});
    const sent = await new LinqMessaging({
      apiKey: API_KEY,
      fromNumber: OUR_NUMBER,
      fetch: linq.fn,
      pictures: photos.pictures,
    }).send(
      message([
        { type: "media", url: "https://photos.dealer.test/a.jpg" },
        { type: "text", value: "Card one" },
        { type: "media", url: "https://photos.dealer.test/a.jpg" },
        { type: "text", value: "Card two" },
      ]),
      "key-1",
    );
    expect(photos.asked).toHaveLength(1);
    expect(sent.picturesNotSent).toHaveLength(1);
    expect(sentParts(linq.calls)).toEqual([{ type: "text", value: "Card one\n\nCard two" }]);
  });
});

describe("a picture by address with no source (PHOTO_DELIVERY=link)", () => {
  it("goes to Linq as its address in exactly today's request, and nothing is uploaded", async () => {
    const linq = fakeLinq();
    await adapter(linq).send(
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
      `${PICTURES_NOT_SENT}: dealer.test: refused by its host (HTTP 403); its upload was refused (HTTP 400, code 1005, trace ${TRACE}); not ready in time; not a picture type the texting provider takes`,
    );
    // A host is named by its last two labels only, and a host of one label as it is.
    expect(
      picturesNotSentNote([
        { cause: "too_many", host: "a.b.cdn.dealer.example" },
        { cause: "unreachable", host: "dealer" },
      ]),
    ).toBe(
      `${PICTURES_NOT_SENT}: dealer.example: more pictures than one text prepares; dealer: its host could not be reached`,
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

describe("the pictures a send uploaded, reported so that each is deleted at Linq", () => {
  const refused = (code: number) =>
    json(400, { success: false, error: { status: 400, code, message: "x", doc_url: "x" } });

  it("lists as used those in the request Linq took, and as unused one whose PUT failed", async () => {
    const linq = fakeLinq({
      put: (_, nth) => new Response(null, { status: nth === 2 ? 403 : 200 }),
    });
    const sent = await adapter(linq).send(
      message([
        picture(JPEG),
        { type: "text", value: "Card one" },
        picture(JPEG, "card-2.jpg"),
        { type: "text", value: "Card two" },
      ]),
      "key-1",
    );
    // Linq made an attachment for the second picture, whose bytes its host refused: it went out
    // in nothing, so it is deleted at once.
    expect(sent.uploads).toEqual({ used: [attachmentId(1)], unused: [attachmentId(2)] });
  });

  it("lists every upload as unused when the words went alone after Linq refused the pictures", async () => {
    const linq = fakeLinq({
      send: (_, nth) =>
        nth === 1 ? refused(1005) : json(201, { chat: { message: { id: MESSAGE_ID } } }),
    });
    const sent = await adapter(linq).send(
      message([picture(JPEG), { type: "text", value: "Card" }]),
      "key-1",
    );
    expect(sent.picturesLeftOut).toMatchObject({ status: 400, code: 1005 });
    expect(sent.uploads).toEqual({ used: [], unused: [attachmentId(1)] });
  });

  it("gives a definite refusal every upload as unused, and an unknown outcome its used ones", async () => {
    const refusedLinq = fakeLinq({ send: () => refused(1002) });
    const refusal = adapter(refusedLinq).send(
      message([picture(JPEG), { type: "text", value: "Card" }]),
      "key-1",
    );
    await expect(refusal).rejects.toBeInstanceOf(DefiniteFailure);
    expect(uploadsOf(await refusal.catch((error: unknown) => error))).toEqual({
      used: [],
      unused: [attachmentId(1)],
    });

    const unknownLinq = fakeLinq({ send: () => json(500, { anything: true }) });
    const unknown = await adapter(unknownLinq)
      .send(message([picture(JPEG), { type: "text", value: "Card" }]), "key-1")
      .catch((error: unknown) => error);
    expect(unknown).not.toBeInstanceOf(DefiniteFailure);
    // The text may have gone out with it, so it is kept until it is settled or its time is up.
    expect(uploadsOf(unknown)).toEqual({ used: [attachmentId(1)], unused: [] });
  });

  it("gives a text refused at its deadline every upload as unused", async () => {
    let clock = 0;
    const linq = fakeLinq({
      upload: (call, nth) => {
        clock = 55_000;
        return uploadAnswer(call, nth);
      },
    });
    const error = await new LinqMessaging({
      apiKey: API_KEY,
      fromNumber: OUR_NUMBER,
      fetch: linq.fn,
      uploadLookup: linq.lookup,
      uploadFetch: linq.put,
      now: () => clock,
    })
      .send(message([picture(JPEG), { type: "text", value: "Card" }]), "key-1")
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(DefiniteFailure);
    expect(uploadsOf(error)).toEqual({ used: [], unused: [attachmentId(1)] });
  });

  it("reports none for a text with no upload", async () => {
    const linq = fakeLinq();
    const sent = await adapter(linq).send(message([{ type: "text", value: "Words" }]), "key-1");
    expect(sent).not.toHaveProperty("uploads");
    const error = await adapter(fakeLinq({ send: () => refused(1002) }))
      .send(message([{ type: "text", value: "Words" }]), "key-1")
      .catch((thrown: unknown) => thrown);
    expect(uploadsOf(error)).toBeUndefined();
  });
});

describe("deleting a picture uploaded to Linq", () => {
  const id = attachmentId(7);
  const linqError = (status: number, code: number, headers: Record<string, string> = {}) =>
    json(status, { success: false, error: { status, code, message: "x", doc_url: "x" } }, headers);

  it("makes one DELETE of the attachment, with our key and no redirect, and 204 is deleted", async () => {
    const linq = fakeLinq();
    expect(await adapter(linq).deleteUpload(id)).toEqual({ outcome: "deleted" });
    expect(linq.calls).toHaveLength(1);
    expect(linq.calls[0]).toMatchObject({
      method: "DELETE",
      url: `${UPLOADS_URL}/${id}`,
      redirect: "error",
    });
    expect(linq.calls[0]?.headers.Authorization).toBe(`Bearer ${API_KEY}`);
  });

  it("takes Linq's own 404 for an attachment it has not as gone already", async () => {
    const linq = fakeLinq({ remove: () => linqError(404, 2001) });
    expect(await adapter(linq).deleteUpload(id)).toEqual({ outcome: "gone" });
    // A 404 that is not Linq's error body is no word of Linq's, and is not known.
    const bare = fakeLinq({ remove: () => new Response("not here", { status: 404 }) });
    expect(await adapter(bare).deleteUpload(id)).toEqual({ outcome: "unknown", status: 404 });
  });

  it("keeps a refusal's status, code and trace id, and calls any other answer unknown", async () => {
    const linq = fakeLinq({ remove: () => linqError(401, 2004, { "X-Trace-ID": TRACE }) });
    expect(await adapter(linq).deleteUpload(id)).toEqual({
      outcome: "refused",
      status: 401,
      code: 2004,
      traceId: TRACE,
    });
    const failing = fakeLinq({ remove: () => linqError(500, 3001) });
    expect(await adapter(failing).deleteUpload(id)).toEqual({
      outcome: "unknown",
      status: 500,
      code: 3001,
    });
    const broken = fakeLinq({
      remove: () => {
        throw new Error("socket hang up");
      },
    });
    expect(await adapter(broken).deleteUpload(id)).toEqual({ outcome: "unknown" });
    // One request each, never a second, whatever came of it.
    expect([linq.counts.remove, failing.counts.remove, broken.counts.remove]).toEqual([1, 1, 1]);
  });

  it("asks nothing for an id that is not a UUID", async () => {
    const linq = fakeLinq();
    expect(await adapter(linq).deleteUpload("../chats")).toEqual({ outcome: "unknown" });
    expect(linq.calls).toHaveLength(0);
  });
});

describe("a text Linq reports settled", () => {
  const read = (payload: unknown) =>
    readLinqEvent(payload, { ourNumber: OUR_NUMBER, now: new Date() });

  it("is settled when delivered, and when it failed with any code but the one that may still arrive", () => {
    expect(
      read({ event_type: "message.delivered", data: { id: MESSAGE_ID, parts: [] } }),
    ).toMatchObject({ kind: "ignored", settled: MESSAGE_ID });
    expect(
      read({ event_type: "message.failed", data: { message_id: MESSAGE_ID, code: 4007 } }),
    ).toMatchObject({ kind: "ignored", settled: MESSAGE_ID });
    const mayArrive = read({
      event_type: "message.failed",
      data: { message_id: MESSAGE_ID, code: LINQ_MAY_STILL_ARRIVE },
    });
    expect(mayArrive).toMatchObject({ kind: "ignored" });
    expect(mayArrive).not.toHaveProperty("settled");
    // An id in no shape Linq gives settles nothing.
    expect(read({ event_type: "message.delivered", data: { id: "a b" } })).not.toHaveProperty(
      "settled",
    );
  });
});
