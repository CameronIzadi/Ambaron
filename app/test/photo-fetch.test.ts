// The app's own fetch of a dealer's photo (src/listings/photo-fetch.ts), and the Linq adapter
// sending what it read. Every name and request is answered by the test: nothing reaches the
// network. The hosts are invented `.test` names.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { LinqMessaging } from "../src/channels/linq.js";
import type { OutboundPart } from "../src/channels/types.js";
import type {
  ResolvedAddress,
  SiteFetch,
  SiteLookup,
  SiteRequestInit,
  SiteResponse,
} from "../src/dealers/site-net.js";
import {
  DealerPhotoSource,
  PHOTO_USER_AGENT,
  photoAddressFault,
} from "../src/listings/photo-fetch.js";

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

const ascii = (text: string) => [...text].map((character) => character.charCodeAt(0));
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(60).fill(7)]);
const WEBP = new Uint8Array([
  ...ascii("RIFF"),
  0,
  0,
  0,
  0,
  ...ascii("WEBPVP8 "),
  ...new Array(30).fill(2),
]);

const PUBLIC: ResolvedAddress = { address: "93.184.215.14", family: 4 };

/** A lookup that answers only the names it was given. */
function lookupOf(
  names: Record<string, readonly ResolvedAddress[]>,
): SiteLookup & { asked: string[] } {
  const asked: string[] = [];
  const lookup = (async (hostname: string) => {
    asked.push(hostname);
    const found = names[hostname];
    if (found === undefined) {
      throw new Error("ENOTFOUND");
    }
    return found;
  }) as SiteLookup & { asked: string[] };
  lookup.asked = asked;
  return lookup;
}

interface Asked {
  url: string;
  init: SiteRequestInit;
  pinned: ResolvedAddress;
}

/** An answer, its body given in chunks; it counts the chunks read and its releases. */
function answer(
  status: number,
  body: readonly Uint8Array[] = [],
  headers: Record<string, string> = {},
): SiteResponse & { chunksRead: number; released: number } {
  const response = {
    status,
    headers: new Headers(headers),
    chunksRead: 0,
    released: 0,
    body: {
      async *[Symbol.asyncIterator]() {
        for (const chunk of body) {
          response.chunksRead += 1;
          yield chunk;
        }
      },
    },
    release: async () => {
      response.released += 1;
    },
  };
  return response;
}

/** A transport that answers only the addresses it was given, and records each request. */
function transportOf(
  pages: Record<string, () => SiteResponse | Promise<SiteResponse>>,
): SiteFetch & { asked: Asked[] } {
  const asked: Asked[] = [];
  const fetch = (async (url: string, init: SiteRequestInit, pinned: ResolvedAddress) => {
    asked.push({ url, init, pinned });
    const page = pages[url];
    if (page === undefined) {
      throw new Error(`unexpected request ${url}`);
    }
    return page();
  }) as SiteFetch & { asked: Asked[] };
  fetch.asked = asked;
  return fetch;
}

const PHOTO = "https://photos.dealer.test/inventory/car-1.jpg";
const never = new AbortController().signal;

function source(
  pages: Record<string, () => SiteResponse | Promise<SiteResponse>>,
  names: Record<string, readonly ResolvedAddress[]> = {
    "photos.dealer.test": [PUBLIC],
    "cdn.dealer.test": [PUBLIC],
  },
  timeoutMs?: number,
) {
  const fetch = transportOf(pages);
  const lookup = lookupOf(names);
  return {
    fetch,
    lookup,
    photos: new DealerPhotoSource({ fetch, lookup, ...(timeoutMs ? { timeoutMs } : {}) }),
  };
}

describe("a dealer's photo, read by the app", () => {
  it("is read once from a checked address, as our own agent, and its type is decided by its bytes", async () => {
    const page = answer(200, [JPEG], { "content-type": "image/webp" });
    const { photos, fetch, lookup } = source({ [PHOTO]: () => page });
    const read = await photos.bytesOf(PHOTO, never);
    expect(read).toEqual({ ok: true, bytes: JPEG, contentType: "image/jpeg" });
    expect(lookup.asked).toEqual(["photos.dealer.test"]);
    expect(fetch.asked).toHaveLength(1);
    expect(fetch.asked[0]?.pinned).toEqual(PUBLIC);
    expect(fetch.asked[0]?.init.headers).toEqual({
      "User-Agent": PHOTO_USER_AGENT,
      Accept: "image/jpeg, image/png, image/gif, image/heic",
      "Accept-Encoding": "identity",
    });
    expect(page.released).toBe(1);
  });

  it("is left out with the host's status when the host refuses it, and never asked again", async () => {
    for (const status of [403, 404, 500]) {
      const page = answer(status, [new Uint8Array(ascii("AccessDenied"))]);
      const { photos, fetch } = source({ [PHOTO]: () => page });
      expect(await photos.bytesOf(PHOTO, never)).toEqual({
        ok: false,
        leftOut: { cause: "host_refused", status },
      });
      expect(fetch.asked).toHaveLength(1);
      expect(page.chunksRead).toBe(0);
      expect(page.released).toBe(1);
    }
  });

  it("is left out when its bytes are WebP behind a .jpg address", async () => {
    const { photos } = source({
      [PHOTO]: () => answer(200, [WEBP], { "content-type": "image/jpeg" }),
    });
    expect(await photos.bytesOf(PHOTO, never)).toEqual({
      ok: false,
      leftOut: { cause: "not_a_type" },
    });
  });

  it("is left out when it is empty or sent compressed", async () => {
    const empty = source({ [PHOTO]: () => answer(200, []) });
    expect(await empty.photos.bytesOf(PHOTO, never)).toEqual({
      ok: false,
      leftOut: { cause: "not_a_type" },
    });
    const zipped = source({ [PHOTO]: () => answer(200, [JPEG], { "content-encoding": "gzip" }) });
    expect(await zipped.photos.bytesOf(PHOTO, never)).toEqual({
      ok: false,
      leftOut: { cause: "not_a_type" },
    });
  });

  it("stops reading at the size cap, whether the host says its length or not", async () => {
    const said = answer(200, [JPEG], { "content-length": String(5 * 1024 * 1024 + 1) });
    const saidSource = source({ [PHOTO]: () => said });
    expect(await saidSource.photos.bytesOf(PHOTO, never)).toEqual({
      ok: false,
      leftOut: { cause: "too_large" },
    });
    expect(said.chunksRead).toBe(0);

    const chunk = new Uint8Array(1024 * 1024);
    chunk.set([0xff, 0xd8, 0xff]);
    const unsaid = answer(200, new Array(20).fill(chunk));
    const unsaidSource = source({ [PHOTO]: () => unsaid });
    expect(await unsaidSource.photos.bytesOf(PHOTO, never)).toEqual({
      ok: false,
      leftOut: { cause: "too_large" },
    });
    expect(unsaid.chunksRead).toBe(6);
    expect(unsaid.released).toBe(1);
  });

  it("follows a redirect only to an address that passes every check", async () => {
    const elsewhere = "https://cdn.dealer.test/img/car-1.jpg";
    const relative = source({
      [PHOTO]: () => answer(302, [], { location: "/moved/car-1.jpg" }),
      "https://photos.dealer.test/moved/car-1.jpg": () => answer(301, [], { location: elsewhere }),
      [elsewhere]: () => answer(200, [JPEG]),
    });
    expect(await relative.photos.bytesOf(PHOTO, never)).toMatchObject({ ok: true });
    expect(relative.fetch.asked.map((asked) => asked.url)).toEqual([
      PHOTO,
      "https://photos.dealer.test/moved/car-1.jpg",
      elsewhere,
    ]);

    for (const [location, cause] of [
      ["https://10.0.0.5/car-1.jpg", "private_address"],
      ["https://[::1]/car-1.jpg", "private_address"],
      ["https://intranet/car-1.jpg", "private_address"],
      ["https://photos.local/car-1.jpg", "private_address"],
      ["http://photos.dealer.test/car-1.jpg", "not_https"],
      ["https://user:pw@photos.dealer.test/car-1.jpg", "not_https"],
      ["https://photos.dealer.test:8443/car-1.jpg", "not_https"],
      ["file:///etc/passwd", "not_https"],
    ] as const) {
      const { photos, fetch } = source({ [PHOTO]: () => answer(302, [], { location }) });
      expect(await photos.bytesOf(PHOTO, never)).toEqual({ ok: false, leftOut: { cause } });
      expect(fetch.asked).toHaveLength(1);
    }
  });

  it("does not follow a redirect to a name that leads to a private address", async () => {
    const { photos, fetch, lookup } = source(
      { [PHOTO]: () => answer(302, [], { location: "https://inner.dealer.test/car-1.jpg" }) },
      {
        "photos.dealer.test": [PUBLIC],
        "inner.dealer.test": [PUBLIC, { address: "169.254.169.254", family: 4 }],
      },
    );
    expect(await photos.bytesOf(PHOTO, never)).toEqual({
      ok: false,
      leftOut: { cause: "private_address" },
    });
    expect(lookup.asked).toEqual(["photos.dealer.test", "inner.dealer.test"]);
    expect(fetch.asked).toHaveLength(1);
  });

  it("follows at most three redirects", async () => {
    const hop = (n: number) => `https://photos.dealer.test/hop-${n}.jpg`;
    const { photos, fetch } = source({
      [PHOTO]: () => answer(302, [], { location: hop(1) }),
      [hop(1)]: () => answer(302, [], { location: hop(2) }),
      [hop(2)]: () => answer(302, [], { location: hop(3) }),
      [hop(3)]: () => answer(302, [], { location: hop(4) }),
    });
    expect(await photos.bytesOf(PHOTO, never)).toEqual({
      ok: false,
      leftOut: { cause: "host_refused", status: 302 },
    });
    expect(fetch.asked).toHaveLength(4);
  });

  it("asks nothing of an address that is not a plain https one on the public web", async () => {
    expect(photoAddressFault(PHOTO)).toBeUndefined();
    for (const [address, cause] of [
      ["http://photos.dealer.test/a.jpg", "not_https"],
      ["https://photos.dealer.test:444/a.jpg", "not_https"],
      ["not an address", "not_https"],
      ["https://127.0.0.1/a.jpg", "private_address"],
      ["https://localhost/a.jpg", "private_address"],
    ] as const) {
      const { photos, fetch, lookup } = source({});
      expect(await photos.bytesOf(address, never)).toEqual({ ok: false, leftOut: { cause } });
      expect(lookup.asked).toHaveLength(0);
      expect(fetch.asked).toHaveLength(0);
    }
  });

  it("is left out as unreachable when its name is not found or the connection fails", async () => {
    const unnamed = source({}, {});
    expect(await unnamed.photos.bytesOf(PHOTO, never)).toEqual({
      ok: false,
      leftOut: { cause: "unreachable" },
    });
    expect(unnamed.fetch.asked).toHaveLength(0);
    const refused = source({
      [PHOTO]: () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(await refused.photos.bytesOf(PHOTO, never)).toEqual({
      ok: false,
      leftOut: { cause: "unreachable" },
    });
  });

  it("is left out as not ready in time when the host is slow, and a late answer is let go", async () => {
    const late = answer(200, [JPEG]);
    let answerLate: (response: SiteResponse) => void = () => {};
    const slow = source(
      { [PHOTO]: () => new Promise<SiteResponse>((resolve) => (answerLate = resolve)) },
      undefined,
      30,
    );
    const started = performance.now();
    expect(await slow.photos.bytesOf(PHOTO, never)).toEqual({
      ok: false,
      leftOut: { cause: "timed_out" },
    });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(slow.fetch.asked[0]?.init.signal.aborted).toBe(true);
    answerLate(late);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(late.released).toBe(1);
  });

  it("ends with the caller's signal", async () => {
    const stop = new AbortController();
    stop.abort();
    const { photos, lookup } = source({ [PHOTO]: () => answer(200, [JPEG]) });
    expect(await photos.bytesOf(PHOTO, stop.signal)).toEqual({
      ok: false,
      leftOut: { cause: "timed_out" },
    });
    expect(lookup.asked).toHaveLength(0);
  });
});

describe("a text whose photos the app reads (PHOTO_DELIVERY=upload)", () => {
  const BASE = "https://api.linqapp.com/api/partner";

  it("leaves one car as words when its photo's host refuses, and the others keep their pictures", async () => {
    const cars = [1, 2, 3].map((n) => `https://photos.dealer.test/car-${n}.jpg`);
    const photos = source({
      [cars[0] as string]: () => answer(200, [JPEG]),
      [cars[1] as string]: () => answer(403, []),
      [cars[2] as string]: () => answer(200, [JPEG]),
    });
    const linqCalls: { method: string; url: string; body: unknown }[] = [];
    let uploads = 0;
    const linqFetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
      linqCalls.push({ method, url, body });
      if (method === "POST" && url === `${BASE}/v3/attachments`) {
        uploads += 1;
        const asked = body as { content_type: string; size_bytes: number };
        return new Response(
          JSON.stringify({
            attachment_id: `aaaaaaaa-bbbb-4ccc-8ddd-00000000000${uploads}`,
            upload_url: `https://uploads.linq.test/${uploads}`,
            download_url: `https://cdn.linq.test/${uploads}.jpg`,
            http_method: "PUT",
            expires_at: "2026-12-04T12:15:00Z",
            required_headers: {
              "Content-Type": asked.content_type,
              "Content-Length": String(asked.size_bytes),
            },
          }),
          { status: 200 },
        );
      }
      if (method === "POST" && url === `${BASE}/v3/chats`) {
        return new Response(
          JSON.stringify({
            chat: { id: "chat-1", message: { id: "11111111-2222-4333-8444-555555555555" } },
          }),
          { status: 201 },
        );
      }
      throw new Error(`unexpected request ${method} ${url}`);
    }) as typeof fetch;
    const linq = new LinqMessaging({
      apiKey: "linq-test-key",
      fromNumber: "+15550109999",
      fetch: linqFetch,
      pictures: photos.photos,
      // The PUT of each picture's bytes, through the checked path, answered here.
      uploadLookup: async () => [{ address: "93.184.215.14", family: 4 }],
      uploadFetch: async (url, init) => {
        linqCalls.push({ method: init.method ?? "GET", url, body: init.body });
        return {
          status: 200,
          headers: new Headers(),
          body: { async *[Symbol.asyncIterator]() {} },
          release: async () => {},
        };
      },
    });
    const parts: OutboundPart[] = [{ type: "text", value: "Three cars" }];
    cars.forEach((url, index) => {
      parts.push({ type: "media", url }, { type: "text", value: `Car ${index + 1}` });
    });
    const sent = await linq.send(
      { to: "+15550101234", channel: "imessage", body: "x", parts },
      "key-1",
    );

    expect(sent.picturesNotSent).toEqual([
      { cause: "host_refused", status: 403, host: "photos.dealer.test" },
    ]);
    // Linq is never handed a dealer's address: only the two uploaded pictures, by id.
    const chats = linqCalls.filter((call) => call.url === `${BASE}/v3/chats`);
    expect(chats).toHaveLength(1);
    const [chat] = chats;
    expect((chat as { body: { message: { parts: unknown[] } } }).body.message.parts).toEqual([
      { type: "text", value: "Three cars" },
      { type: "media", attachment_id: "aaaaaaaa-bbbb-4ccc-8ddd-000000000001" },
      { type: "text", value: "Car 1\n\nCar 2" },
      { type: "media", attachment_id: "aaaaaaaa-bbbb-4ccc-8ddd-000000000002" },
      { type: "text", value: "Car 3" },
    ]);
    expect(JSON.stringify(linqCalls)).not.toContain("photos.dealer.test");
    expect(photos.fetch.asked).toHaveLength(3);
  });
});
