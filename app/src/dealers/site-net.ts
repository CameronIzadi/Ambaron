// Holding a dealer site's address to the public web (docs/dealers.md, "Reading a dealer's own
// site"). A dealer's website comes from a listings provider, which is outside content, so before
// every request and after every redirect the address is held to the checks of
// docs/listings.md rule 5, its name is looked up, and every address the name leads to must be a
// public one. The request is then made to an address that was checked, so a name that answers
// differently a moment later cannot send the server to an inner address.

import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { cleanListingAddress } from "../listings/desk.js";

/** One address a name led to, as Node's lookup gives it. */
export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Looks a name up. Tests pass their own, so nothing reaches the network. */
export type SiteLookup = (hostname: string) => Promise<readonly ResolvedAddress[]>;

/**
 * One request to a page, made to the checked address `pinned` while the request still names the
 * site's own host (for TLS and the Host header). Tests pass their own.
 */
export type SiteFetch = (
  url: string,
  init: RequestInit,
  pinned: ResolvedAddress,
) => Promise<Response>;

/**
 * Every range that is not the public internet, IPv4 and IPv6: "this network", private,
 * carrier-grade, loopback, link-local, protocol and documentation ranges, 6to4 relays,
 * benchmarking, multicast and reserved (RFC 6890 and the IANA special-purpose registries), and
 * the IPv6 forms that carry an IPv4 address (mapped, NAT64, 6to4, Teredo) or are not routed.
 */
const NOT_PUBLIC = (() => {
  const list = new BlockList();
  const v4: [string, number][] = [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ];
  for (const [network, prefix] of v4) {
    list.addSubnet(network, prefix, "ipv4");
  }
  const v6: [string, number][] = [
    ["::", 128],
    ["::1", 128],
    // Not ::ffff:0:0/96, the IPv4-mapped range: Node's BlockList checks a mapped address against
    // the IPv4 rules above, and an IPv4 address against this rule, so listing it would refuse
    // every IPv4 address. A mapped private address is refused by the IPv4 rules.
    ["64:ff9b::", 96],
    ["64:ff9b:1::", 48],
    ["100::", 64],
    ["2001::", 23],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["3fff::", 20],
    ["5f00::", 16],
    ["fc00::", 7],
    ["fe80::", 10],
    ["fec0::", 10],
    ["ff00::", 8],
  ];
  for (const [network, prefix] of v6) {
    list.addSubnet(network, prefix, "ipv6");
  }
  return list;
})();

/** Whether an IP address is on the public internet. Anything that does not read as one is not. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) {
    return false;
  }
  return !NOT_PUBLIC.check(address, family === 4 ? "ipv4" : "ipv6");
}

/**
 * The site's address, when it may be read: https, no credentials, no port, a public host name,
 * at most 500 characters, written as the parser writes it (docs/listings.md, rule 5). Undefined
 * otherwise.
 */
export function publicSiteUrl(value: string): URL | undefined {
  // A website given as a bare origin ("https://dealer.example") is the same address the parser
  // writes with its slash; anything else must already be written as the parser writes it.
  let written = value;
  if (URL.canParse(value) && new URL(value).href === `${value}/`) {
    written = `${value}/`;
  }
  const clean = cleanListingAddress(written);
  return clean === null ? undefined : new URL(clean);
}

/** Whether two hosts are one site: the same name, with or without a leading "www.". */
export function sameSite(a: string, b: string): boolean {
  const bare = (host: string) => host.toLowerCase().replace(/^www\./, "");
  return bare(a) === bare(b);
}

/** Node's own lookup: every address the name leads to, in the order the system gives them. */
export const systemLookup: SiteLookup = async (hostname) => {
  const found = await dnsLookup(hostname, { all: true, verbatim: true });
  return found.map((entry) => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 }));
};

/**
 * A request made through a connection to the checked address alone. undici's Agent is given a
 * lookup that answers with that address whatever it is asked, so the socket goes there while
 * the URL, and so TLS's server name and the Host header, stay the site's own. Node's built-in
 * fetch takes no such option, which is why undici is a dependency.
 */
export const pinnedFetch: SiteFetch = async (url, init, pinned) => {
  const agent = new Agent({
    connect: {
      lookup: (_hostname, options, callback) => {
        if ((options as { all?: boolean }).all) {
          (callback as (error: null, addresses: { address: string; family: number }[]) => void)(
            null,
            [{ address: pinned.address, family: pinned.family }],
          );
        } else {
          callback(null, pinned.address, pinned.family);
        }
      },
    },
  });
  let response: Awaited<ReturnType<typeof undiciFetch>>;
  try {
    response = await undiciFetch(url, {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher: agent,
    });
  } catch (error) {
    await agent.destroy();
    throw error;
  }
  const headers = new Headers([...response.headers]);
  const source = response.body;
  // A Response with one of these statuses may not have a body at all.
  if (!source || [204, 205, 304].includes(response.status)) {
    await source?.cancel();
    await agent.close();
    return new Response(null, { status: response.status, headers });
  }
  // The body is handed on as a stream, so the caller's cap holds while it is read, and the
  // connection is let go once the body ends or the caller stops reading it.
  const reader = source.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          void agent.close();
          return;
        }
        controller.enqueue(value);
      },
      async cancel() {
        await reader.cancel();
        await agent.destroy();
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status: response.status, headers });
};

/**
 * A body of at most `max` bytes. One that says it is longer is refused before any of it is read,
 * and one that says nothing is read only up to the limit. Undefined when it is over.
 */
export async function readCapped(response: Response, max: number): Promise<Uint8Array | undefined> {
  const length = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(length) && length > max) {
    await response.body?.cancel();
    return undefined;
  }
  if (!response.body) {
    return new Uint8Array();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}
