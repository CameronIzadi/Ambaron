// A small web held by the tests of the site reader: pages served by a fetch the test passes and
// names answered by a lookup the test passes. Every dealer, address and page here is invented, on
// .example and .test names. A request or a lookup for anything the test did not hold is recorded
// and fails, so no test can reach the network by a slip.

import type { ResolvedAddress, SiteFetch, SiteLookup } from "../src/dealers/site-net.js";

export interface HeldAnswer {
  status?: number;
  body?: string;
  type?: string;
  headers?: Record<string, string>;
  /** Never answers: the request waits until it is aborted. */
  silent?: boolean;
}

export interface Request {
  url: string;
  pinned: ResolvedAddress;
  userAgent: string | null;
  redirect: string | undefined;
}

/** Public-looking addresses, never connected to: nothing here makes a connection. */
export const PUBLIC_V4 = "93.184.215.14";
export const PUBLIC_V6 = "2a00:1450:4001:82a::200e";

export function heldWeb(
  answers: Record<string, HeldAnswer>,
  names: Record<string, readonly string[]> = {},
) {
  const requests: Request[] = [];
  const unexpected: string[] = [];
  let inFlight = 0;
  let mostInFlight = 0;
  const fetch: SiteFetch = async (url, init, pinned) => {
    inFlight += 1;
    mostInFlight = Math.max(mostInFlight, inFlight);
    try {
      const headers = new Headers(init.headers);
      requests.push({
        url,
        pinned,
        userAgent: headers.get("user-agent"),
        redirect: init.redirect,
      });
      const held = answers[url];
      if (!held) {
        unexpected.push(`fetch ${url}`);
        throw new Error(`the test holds no page at ${url}`);
      }
      if (held.silent) {
        await new Promise<never>((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      // A tick, so that two requests made at once would be seen at once.
      await new Promise((resolve) => setTimeout(resolve, 1));
      return new Response(held.body ?? "", {
        status: held.status ?? 200,
        headers: { "content-type": held.type ?? "text/html; charset=utf-8", ...held.headers },
      });
    } finally {
      inFlight -= 1;
    }
  };
  const lookup: SiteLookup = async (hostname) => {
    const held = names[hostname];
    if (held) {
      return held.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }) as const);
    }
    if (hostname.endsWith(".example") || hostname.endsWith(".test")) {
      return [{ address: PUBLIC_V4, family: 4 }];
    }
    unexpected.push(`lookup ${hostname}`);
    throw new Error(`the test holds no name ${hostname}`);
  };
  return {
    fetch,
    lookup,
    requests,
    unexpected,
    get mostInFlight() {
      return mostInFlight;
    },
  };
}

/** A page of HTML with a title and a body. */
export function html(title: string, body: string, head = ""): string {
  return `<!doctype html><html><head><title>${title}</title>${head}</head><body>${body}</body></html>`;
}

export const ROBOTS_OPEN = "User-agent: *\nAllow: /\n";
