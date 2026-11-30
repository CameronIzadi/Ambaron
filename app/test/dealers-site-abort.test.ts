// A reading of a dealer's site that its caller gives up (src/dealers/site.ts, `read`'s signal):
// the reach shown before paying aborts the readings still going at its deadline. No request is
// made once the signal has aborted, and the one in flight is let go. The fetch and the lookup are
// the test's own: nothing reaches the network.

import { describe, expect, it } from "vitest";
import { OwnSiteReader } from "../src/dealers/own-site.js";
import type { ResolvedAddress, SiteFetch, SiteLookup } from "../src/dealers/site-net.js";

const AGENT = "AmbaronBot/1.0 (+https://example.org/bot)";
const PUBLIC: ResolvedAddress = { address: "93.184.215.14", family: 4 };

function reader(fetch: SiteFetch, lookup: SiteLookup) {
  return new OwnSiteReader({
    userAgent: AGENT,
    pageMaxBytes: 1_000_000,
    pauseMs: 0,
    fetch,
    lookup,
    sleep: async () => {},
  });
}

describe("a reading its caller gives up", () => {
  it("asks for nothing when the signal has aborted before it starts", async () => {
    const asked: string[] = [];
    const abort = new AbortController();
    abort.abort();
    const reading = await reader(
      async (url) => {
        asked.push(url);
        throw new Error("no request was to be made");
      },
      async (host) => {
        asked.push(host);
        return [PUBLIC];
      },
    ).read({ website: "https://www.northside-motors.example/" }, { signal: abort.signal });
    expect(asked).toEqual([]);
    expect(reading.state).toBe("unreadable");
  });

  it("lets the request in flight go when the signal aborts, and asks for nothing after it", async () => {
    const asked: string[] = [];
    const abort = new AbortController();
    const signals: AbortSignal[] = [];
    const working = reader(
      (url, init) => {
        asked.push(url);
        signals.push(init.signal);
        // The answer never comes: only the abort ends this request.
        return new Promise(() => {
          abort.abort();
        });
      },
      async () => [PUBLIC],
    ).read({ website: "https://www.northside-motors.example/" }, { signal: abort.signal });
    const reading = await working;
    expect(asked).toEqual(["https://www.northside-motors.example/robots.txt"]);
    expect(signals[0]?.aborted).toBe(true);
    expect(reading.state).toBe("unreadable");
  });

  it("ends the pause between two requests when the signal aborts, and asks for nothing after it", async () => {
    const asked: string[] = [];
    const abort = new AbortController();
    let pausing = false;
    const held = new OwnSiteReader({
      userAgent: AGENT,
      pageMaxBytes: 1_000_000,
      pauseMs: 60_000,
      // The pause never ends by itself: only the abort can end it.
      sleep: () => {
        pausing = true;
        return new Promise(() => {});
      },
      fetch: async (url) => {
        asked.push(url);
        // robots.txt is not there: every page may be read, after the pause.
        return {
          status: 404,
          headers: new Headers(),
          body: (async function* () {})(),
          release: async () => {},
        };
      },
      lookup: async () => [PUBLIC],
    });
    const working = held.read(
      { website: "https://www.northside-motors.example/" },
      { signal: abort.signal },
    );
    for (let tries = 0; !pausing && tries < 200; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(pausing).toBe(true);
    abort.abort();
    const reading = await working;
    expect(asked).toEqual(["https://www.northside-motors.example/robots.txt"]);
    expect(reading.state).toBe("unreadable");
  });
});
