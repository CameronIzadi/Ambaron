// A small web held by the tests of the site reader: pages served by a fetch the test passes and
// names answered by a lookup the test passes. Every dealer, address and page here is invented, on
// .example and .test names. Only names and pages a test declares are answered: anything else
// asked for throws and is recorded, and guardHeldWebs() fails the test in a shared afterEach when
// anything was recorded or an answer was never let go, so no test can reach the network by a
// slip, and none can pass while the reader caught the throw.

import { afterEach, expect } from "vitest";
import type {
  ResolvedAddress,
  SiteFetch,
  SiteLookup,
  SiteResponse,
} from "../src/dealers/site-net.js";

export interface HeldAnswer {
  status?: number;
  /** The body, sent as one chunk. */
  body?: string;
  /** Or the body in these chunks, in order. */
  chunks?: readonly (string | Uint8Array)[];
  /** After its chunks the body never ends, until the answer is let go. */
  stall?: boolean;
  /** After its chunks the body fails. */
  failBody?: boolean;
  type?: string;
  headers?: Record<string, string>;
  /** Never answers: the request waits until it is aborted. */
  silent?: boolean;
  /** Letting the answer go throws, after it has been let go. */
  releaseFails?: boolean;
}

export interface Request {
  url: string;
  pinned: ResolvedAddress;
  headers: Record<string, string>;
}

/** Public-looking addresses, never connected to: nothing here makes a connection. */
export const PUBLIC_V4 = "93.184.215.14";
export const PUBLIC_V6 = "2a00:1450:4001:82a::200e";

interface Held {
  unexpected: string[];
  inFlight: number;
}
const opened: Held[] = [];

/**
 * Registers the shared afterEach: every web a test held must have been asked for nothing it did
 * not declare, and every answer it gave must have been let go.
 */
export function guardHeldWebs(): void {
  afterEach(() => {
    const problems = opened.flatMap((web) => [
      ...web.unexpected,
      ...(web.inFlight > 0 ? [`${web.inFlight} answer(s) never let go`] : []),
    ]);
    opened.length = 0;
    expect(problems).toEqual([]);
  });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

export function heldWeb(
  answers: Record<string, HeldAnswer>,
  names: Record<string, readonly string[]>,
  options: { lookupDelayMs?: number } = {},
) {
  const requests: Request[] = [];
  /** What happened, in order: lookups, requests, lets-go and (through clock()) pauses. */
  const events: string[] = [];
  const held: Held = { unexpected: [], inFlight: 0 };
  opened.push(held);
  let mostInFlight = 0;

  const fetch: SiteFetch = async (url, init, pinned) => {
    held.inFlight += 1;
    mostInFlight = Math.max(mostInFlight, held.inFlight);
    events.push(`fetch ${url}`);
    requests.push({ url, pinned, headers: { ...init.headers } });
    let answered = false;
    try {
      const answer = answers[url];
      if (!answer) {
        held.unexpected.push(`fetch ${url}`);
        throw new Error(`the test holds no page at ${url}`);
      }
      if (answer.silent) {
        await new Promise<never>((_, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      // A tick, so that two requests made at once would be seen at once.
      await tick();
      const response = respond(url, answer);
      answered = true;
      return response;
    } finally {
      if (!answered) {
        held.inFlight -= 1;
      }
    }
  };

  const respond = (url: string, answer: HeldAnswer): SiteResponse => {
    let letGo: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let done = false;
    const chunks = (answer.chunks ?? (answer.body !== undefined ? [answer.body] : [])).map(
      (chunk) => (typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk),
    );
    const headers = new Headers({
      "content-type": answer.type ?? "text/html; charset=utf-8",
      ...answer.headers,
    });
    return {
      status: answer.status ?? 200,
      headers,
      body: {
        [Symbol.asyncIterator]() {
          let index = 0;
          return {
            async next(): Promise<IteratorResult<Uint8Array>> {
              const chunk = chunks[index];
              if (chunk !== undefined) {
                index += 1;
                await tick();
                return { done: false, value: chunk };
              }
              if (answer.failBody) {
                throw new Error("the body failed");
              }
              if (answer.stall) {
                await released;
              }
              return { done: true, value: undefined };
            },
            async return(): Promise<IteratorResult<Uint8Array>> {
              return { done: true, value: undefined };
            },
          };
        },
      },
      release: async () => {
        if (done) {
          return;
        }
        done = true;
        held.inFlight -= 1;
        events.push(`let go ${url}`);
        letGo();
        if (answer.releaseFails) {
          throw new Error("letting go failed");
        }
      },
    };
  };

  const lookup: SiteLookup = async (hostname) => {
    events.push(`lookup ${hostname}`);
    if (options.lookupDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.lookupDelayMs));
    }
    const addresses = names[hostname];
    if (!addresses) {
      held.unexpected.push(`lookup ${hostname}`);
      throw new Error(`the test holds no name ${hostname}`);
    }
    return addresses.map(
      (address) => ({ address, family: address.includes(":") ? 6 : 4 }) as const,
    );
  };

  return {
    fetch,
    lookup,
    requests,
    events,
    get unexpected() {
      return held.unexpected;
    },
    get inFlight() {
      return held.inFlight;
    },
    get mostInFlight() {
      return mostInFlight;
    },
    /** A clock for the reader's pauses: each is recorded in `events` and passes at once. */
    clock: async (ms: number) => {
      events.push(`pause ${ms}`);
    },
  };
}

/** A page of HTML with a title and a body. */
export function html(title: string, body: string, head = ""): string {
  return `<!doctype html><html><head><title>${title}</title>${head}</head><body>${body}</body></html>`;
}

export const ROBOTS_OPEN = "User-agent: *\nAllow: /\n";
