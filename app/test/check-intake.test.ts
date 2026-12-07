import { describe, expect, it } from "vitest";
import {
  LINK_TEXT_MAX_CHARS,
  LinkReader,
  linkToRead,
  PICTURE_MAX_BYTES,
  PICTURES_MAX,
  sniffPicture,
  takePictures,
  visibleText,
} from "../src/check/intake.js";
import type { SiteFetch, SiteLookup, SiteResponse } from "../src/dealers/site-net.js";

const jpeg = (size = 16) => {
  const bytes = new Uint8Array(size);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  return bytes;
};
const png = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const ascii = (text: string) => new Uint8Array([...text].map((c) => c.charCodeAt(0)));
const webp = () => ascii("RIFF\0\0\0\0WEBPVP8 ");
const heic = () => ascii("\0\0\0\x18ftypheic\0\0\0\0");

describe("pictures", () => {
  it("types JPEG, PNG and WebP from their bytes, and HEIC as heic", () => {
    expect(sniffPicture(jpeg())).toBe("image/jpeg");
    expect(sniffPicture(png())).toBe("image/png");
    expect(sniffPicture(webp())).toBe("image/webp");
    expect(sniffPicture(heic())).toBe("heic");
    expect(sniffPicture(ascii("GIF89a......"))).toBeUndefined();
    expect(sniffPicture(ascii("%PDF-1.7 ...."))).toBeUndefined();
  });

  it("takes one to six pictures and ignores empty files", () => {
    const taken = takePictures([jpeg(), new Uint8Array(0), png()]);
    expect(taken).toEqual({
      ok: true,
      pictures: [
        { type: "image/jpeg", bytes: jpeg() },
        { type: "image/png", bytes: png() },
      ],
    });
  });

  it("refuses none, too many, too large, too much in all, HEIC and anything else", () => {
    expect(takePictures([])).toEqual({ ok: false, refusal: "no_picture" });
    expect(takePictures([new Uint8Array(0)])).toEqual({ ok: false, refusal: "no_picture" });
    expect(takePictures(Array.from({ length: PICTURES_MAX + 1 }, () => jpeg()))).toEqual({
      ok: false,
      refusal: "too_many",
    });
    expect(takePictures([jpeg(PICTURE_MAX_BYTES + 1)])).toEqual({
      ok: false,
      refusal: "too_large",
    });
    const nine = jpeg(9 * 1024 * 1024);
    expect(takePictures([nine, nine, nine, nine])).toEqual({
      ok: false,
      refusal: "total_too_large",
    });
    expect(takePictures([jpeg(), heic()])).toEqual({ ok: false, refusal: "heic" });
    expect(takePictures([ascii("%PDF-1.7 ....")])).toEqual({
      ok: false,
      refusal: "not_a_picture",
    });
  });
});

describe("the words of a page", () => {
  it("keeps what a visitor reads, a line a block, and a table row on one line", () => {
    const text = visibleText(`<!doctype html><html><head><title>T</title>
      <style>.x{}</style><script>var price = 1;</script></head><body>
      <h1>Out-the-door quote</h1><p>Stock&nbsp;A123</p>
      <div hidden>secret</div><span style="display: none">gone</span>
      <table><tr><td>Doc fee</td><td>$999.00</td></tr><tr><td>Total</td><td>$31,200.00</td></tr></table>
      <noscript>enable script</noscript><input type="hidden" value="x"></body></html>`);
    expect(text).toBe("Out-the-door quote\nStock A123\nDoc fee\t$999.00\nTotal\t$31,200.00");
  });

  it("stops at the most characters it hands on", () => {
    const html = `<p>${"word ".repeat(10_000)}</p>`;
    expect(visibleText(html).length).toBeLessThanOrEqual(LINK_TEXT_MAX_CHARS);
  });
});

describe("a link", () => {
  it("takes only an https address on the public web, without its fragment", () => {
    expect(linkToRead(" https://dealer.example/quote/9?x=1#top ")?.href).toBe(
      "https://dealer.example/quote/9?x=1",
    );
    expect(linkToRead("http://dealer.example/quote")).toBeUndefined();
    expect(linkToRead("https://localhost/quote")).toBeUndefined();
    expect(linkToRead("https://10.0.0.1/quote")).toBeUndefined();
    expect(linkToRead("https://user:pw@dealer.example/")).toBeUndefined();
    expect(linkToRead("not a link")).toBeUndefined();
  });

  const page = `<html><body><h1>Your quote</h1><p>Selling price $30,000.00</p><p>Doc fee $999.00</p></body></html>`;

  /** A site of fixed answers, recording every request. */
  function site(
    answers: Record<string, { status: number; type?: string; body?: string; location?: string }>,
  ) {
    const asked: { url: string; agent: string; pinned: string }[] = [];
    const fetch: SiteFetch = async (url, init, pinned) => {
      asked.push({ url, agent: init.headers["User-Agent"] ?? "", pinned: pinned.address });
      const answer = answers[url] ?? { status: 404 };
      const headers = new Headers();
      if (answer.type) headers.set("content-type", answer.type);
      if (answer.location) headers.set("location", answer.location);
      const bytes = new TextEncoder().encode(answer.body ?? "");
      const response: SiteResponse = {
        status: answer.status,
        headers,
        body: (async function* () {
          yield bytes;
        })(),
        release: async () => {},
      };
      return response;
    };
    const lookup: SiteLookup = async (host) =>
      host === "inside.example"
        ? [{ address: "10.0.0.5", family: 4 }]
        : [{ address: "93.184.216.34", family: 4 }];
    const reader = new LinkReader({
      userAgent: "AmbaronBot/1.0 (+https://ambaron.ai/bot)",
      fetch,
      lookup,
    });
    return { reader, asked };
  }

  it("reads a page whose robots file lets our name read it, by our own name, at a checked address", async () => {
    const { reader, asked } = site({
      "https://dealer.example/robots.txt": {
        status: 200,
        type: "text/plain",
        body: "User-agent: *\nDisallow: /private\n",
      },
      "https://dealer.example/quote/9": {
        status: 200,
        type: "text/html; charset=utf-8",
        body: page,
      },
    });
    const read = await reader.read("https://dealer.example/quote/9");
    expect(read).toEqual({
      ok: true,
      text: "Your quote\nSelling price $30,000.00\nDoc fee $999.00",
      host: "dealer.example",
    });
    expect(asked.map((a) => a.url)).toEqual([
      "https://dealer.example/robots.txt",
      "https://dealer.example/quote/9",
    ]);
    expect(asked.every((a) => a.agent === "AmbaronBot/1.0 (+https://ambaron.ai/bot)")).toBe(true);
    expect(asked.every((a) => a.pinned === "93.184.216.34")).toBe(true);
  });

  it("reads a page of a site with no robots file only on its explicit 404", async () => {
    const { reader } = site({
      "https://dealer.example/quote/9": { status: 200, type: "text/html", body: page },
    });
    expect((await reader.read("https://dealer.example/quote/9")).ok).toBe(true);
    const failing = site({
      "https://dealer.example/robots.txt": { status: 500 },
      "https://dealer.example/quote/9": { status: 200, type: "text/html", body: page },
    });
    expect(await failing.reader.read("https://dealer.example/quote/9")).toEqual({
      ok: false,
      refusal: "unreadable",
    });
    expect(failing.asked).toHaveLength(1);
  });

  it("asks for nothing a robots file forbids our name, or that a site refuses", async () => {
    const forbid = site({
      "https://dealer.example/robots.txt": {
        status: 200,
        type: "text/plain",
        body: "User-agent: AmbaronBot\nDisallow: /\n",
      },
    });
    expect(await forbid.reader.read("https://dealer.example/quote/9")).toEqual({
      ok: false,
      refusal: "robots_forbid",
    });
    expect(forbid.asked).toHaveLength(1);
    const refused = site({ "https://dealer.example/robots.txt": { status: 403 } });
    expect(await refused.reader.read("https://dealer.example/quote/9")).toEqual({
      ok: false,
      refusal: "refused",
    });
    const page403 = site({ "https://dealer.example/quote/9": { status: 403 } });
    expect(await page403.reader.read("https://dealer.example/quote/9")).toEqual({
      ok: false,
      refusal: "refused",
    });
    const challenge = site({
      "https://dealer.example/quote/9": {
        status: 200,
        type: "text/html",
        body: "<html><head><title>Just a moment...</title></head><body></body></html>",
      },
    });
    expect(await challenge.reader.read("https://dealer.example/quote/9")).toEqual({
      ok: false,
      refusal: "refused",
    });
  });

  it("follows a redirect only to a checked public https address, reading its robots file first", async () => {
    const { reader, asked } = site({
      "https://short.example/q": { status: 302, location: "https://dealer.example/quote/9" },
      "https://dealer.example/quote/9": { status: 200, type: "text/html", body: page },
    });
    expect((await reader.read("https://short.example/q")).ok).toBe(true);
    expect(asked.map((a) => a.url)).toEqual([
      "https://short.example/robots.txt",
      "https://short.example/q",
      "https://dealer.example/robots.txt",
      "https://dealer.example/quote/9",
    ]);
    const inside = site({
      "https://short.example/q": { status: 302, location: "http://dealer.example/quote/9" },
    });
    expect(await inside.reader.read("https://short.example/q")).toEqual({
      ok: false,
      refusal: "unreadable",
    });
  });

  it("asks nothing of a name that leads to an address off the public web", async () => {
    const { reader, asked } = site({});
    expect(await reader.read("https://inside.example/quote")).toEqual({
      ok: false,
      refusal: "not_a_link",
    });
    expect(asked).toHaveLength(0);
  });

  it("takes only an HTML page with words on it", async () => {
    const pdf = site({
      "https://dealer.example/q.pdf": { status: 200, type: "application/pdf", body: "%PDF" },
    });
    expect(await pdf.reader.read("https://dealer.example/q.pdf")).toEqual({
      ok: false,
      refusal: "not_a_page",
    });
    const empty = site({
      "https://dealer.example/app": {
        status: 200,
        type: "text/html",
        body: "<div id=root></div><script>x</script>",
      },
    });
    expect(await empty.reader.read("https://dealer.example/app")).toEqual({
      ok: false,
      refusal: "no_words",
    });
  });

  it("takes a robots file only as plain text", async () => {
    const json = site({
      "https://dealer.example/robots.txt": {
        status: 200,
        type: "application/json",
        body: '{"error":"not found"}',
      },
      "https://dealer.example/quote/9": { status: 200, type: "text/html", body: page },
    });
    expect(await json.reader.read("https://dealer.example/quote/9")).toEqual({
      ok: false,
      refusal: "unreadable",
    });
    expect(json.asked).toHaveLength(1);
  });

  it("lets go of a name whose lookup outlasts the reading's deadline", async () => {
    const reader = new LinkReader({
      userAgent: "AmbaronBot/1.0 (+https://ambaron.ai/bot)",
      timeoutMs: 50,
      fetch: async () => {
        throw new Error("nothing is asked of a name that was never found");
      },
      lookup: () => new Promise(() => {}),
    });
    const started = Date.now();
    expect(await reader.read("https://dealer.example/quote/9")).toEqual({
      ok: false,
      refusal: "unreadable",
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
