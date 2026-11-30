// Holding a dealer site's address to the public web (docs/dealers.md, "Reading a dealer's own
// site"). A dealer's website comes from a listings provider, which is outside content, so before
// every request and after every redirect the address is held to the checks of
// docs/listings.md rule 5, its name is looked up, and every address the name leads to must be an
// eligible global unicast one. The request is then made to an address that was checked, so a name
// that answers differently a moment later cannot send the server to an inner address.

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
 * The IPv4 blocks of IANA's IPv4 Special-Purpose Address Registry (last updated 2025-10-09, read
 * 2026-11-29), every one refused, the globally reachable ones too: an address a dealer's site
 * lives at is never one of them. Multicast is not in that registry (RFC 5771 assigns it) and is
 * refused with them. Blocks inside a block already listed (192.0.0.0/29 and the others under
 * 192.0.0.0/24, 0.0.0.0/32, 255.255.255.255/32 under 240.0.0.0/4) are named for the record.
 */
export const IPV4_REFUSED: readonly (readonly [string, number, string])[] = [
  ["0.0.0.0", 8, "RFC 791: this network"],
  ["10.0.0.0", 8, "RFC 1918: private use"],
  ["100.64.0.0", 10, "RFC 6598: shared address space"],
  ["127.0.0.0", 8, "RFC 1122: loopback"],
  ["169.254.0.0", 16, "RFC 3927: link local"],
  ["172.16.0.0", 12, "RFC 1918: private use"],
  ["192.0.0.0", 24, "RFC 6890: IETF protocol assignments"],
  ["192.0.2.0", 24, "RFC 5737: documentation (TEST-NET-1)"],
  ["192.31.196.0", 24, "RFC 7535: AS112-v4"],
  ["192.52.193.0", 24, "RFC 7450: AMT"],
  ["192.88.99.0", 24, "RFC 7526: deprecated 6to4 relay anycast"],
  ["192.168.0.0", 16, "RFC 1918: private use"],
  ["192.175.48.0", 24, "RFC 7534: direct delegation AS112 service"],
  ["198.18.0.0", 15, "RFC 2544: benchmarking"],
  ["198.51.100.0", 24, "RFC 5737: documentation (TEST-NET-2)"],
  ["203.0.113.0", 24, "RFC 5737: documentation (TEST-NET-3)"],
  ["224.0.0.0", 4, "RFC 5771: multicast (not in the special-purpose registry)"],
  ["240.0.0.0", 4, "RFC 1112: reserved"],
  ["255.255.255.255", 32, "RFC 8190 and RFC 919: limited broadcast"],
];

/**
 * IPv6: only global unicast, 2000::/3 (RFC 4291), is allowed, and inside it the blocks of IANA's
 * IPv6 Special-Purpose Address Registry (last updated 2025-10-09, read 2026-11-29) are refused.
 * Everything outside 2000::/3 is refused with no exception: loopback, unspecified, the IPv4-mapped
 * and IPv4-translated forms (never unwrapped), NAT64, discard, unique local, link local, multicast
 * and SRv6 SIDs (5f00::/16, RFC 9602, which is outside 2000::/3).
 */
export const IPV6_ALLOWED: readonly [string, number] = ["2000::", 3];
export const IPV6_REFUSED: readonly (readonly [string, number, string])[] = [
  [
    "2001::",
    23,
    "RFC 2928: IETF protocol assignments (Teredo, benchmarking, AMT, ORCHID and more)",
  ],
  ["2001:db8::", 32, "RFC 3849: documentation"],
  ["2002::", 16, "RFC 3056: 6to4"],
  ["2620:4f:8000::", 48, "RFC 7534: direct delegation AS112 service"],
  ["3fff::", 20, "RFC 9637: documentation"],
];

// One list for each family: Node's BlockList checks an IPv4-mapped IPv6 address against IPv4
// rules, and IPv4 addresses against an IPv6 rule for the mapped range, so families are never mixed.
const V4_REFUSED = new BlockList();
for (const [network, prefix] of IPV4_REFUSED) {
  V4_REFUSED.addSubnet(network, prefix, "ipv4");
}
const V6_ALLOWED = new BlockList();
V6_ALLOWED.addSubnet(IPV6_ALLOWED[0], IPV6_ALLOWED[1], "ipv6");
const V6_REFUSED = new BlockList();
for (const [network, prefix] of IPV6_REFUSED) {
  V6_REFUSED.addSubnet(network, prefix, "ipv6");
}

/**
 * Whether an IP address is eligible global unicast: one a public site can live at. Anything that
 * does not read as an address, or carries a zone, is not.
 */
export function isPublicAddress(address: string): boolean {
  if (address.includes("%")) {
    return false;
  }
  const family = isIP(address);
  try {
    if (family === 4) {
      return !V4_REFUSED.check(address, "ipv4");
    }
    if (family === 6) {
      // A dotted IPv4 tail (a mapped, compatible or translated form) is never unwrapped.
      if (address.includes(".")) {
        return false;
      }
      return V6_ALLOWED.check(address, "ipv6") && !V6_REFUSED.check(address, "ipv6");
    }
  } catch {
    // An address BlockList cannot read is not one to connect to.
  }
  return false;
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
