// The network layer of the reader of dealers' sites (src/dealers/site-net.ts): which addresses a
// request may go to, and the real transport. Nothing here makes a connection: addresses are only
// classified, and the transport is given a TLS connector that cannot dial, which hands undici one
// end of an in-memory socket pair while the test plays the site on the other.

import type { Socket } from "node:net";
import { type Duplex, duplexPair } from "node:stream";
import type { ConnectionOptions, TLSSocket } from "node:tls";
import { describe, expect, it } from "vitest";
import { isPublicAddress, pinnedTransport } from "../src/dealers/site-net.js";

/**
 * Every IANA special-purpose block, written here from the registries themselves (both last updated
 * 2025-10-09, read 2026-11-29) and not copied from the code, so the code is checked against them.
 */
const REFUSED_V4: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
  ["255.255.255.255", 32],
];
/** Inside 2000::/3, and so refused only because they are listed. */
const REFUSED_V6_INSIDE_GLOBAL: [string, number][] = [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["2620:4f:8000::", 48],
  ["3fff::", 20],
];
/** Outside 2000::/3: refused because only global unicast is allowed. */
const REFUSED_V6_OUTSIDE_GLOBAL: [string, number][] = [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["::ffff:0:0:0", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["100:0:0:1::", 64],
  ["5f00::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["::", 96],
  ["4000::", 2],
  ["0:0:0:1::", 64],
];

function v4ToNumber(address: string): bigint {
  return address.split(".").reduce((total, part) => (total << 8n) | BigInt(Number(part)), 0n);
}
function numberToV4(value: bigint): string {
  return [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 255n)).join(".");
}
function v6ToNumber(address: string): bigint {
  const [head = "", tail = ""] = address.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = address.includes("::") ? (tail ? tail.split(":") : []) : [];
  const parts = address.includes("::")
    ? [...headParts, ...Array(8 - headParts.length - tailParts.length).fill("0"), ...tailParts]
    : address.split(":");
  return parts.reduce((total, part) => (total << 16n) | BigInt(Number.parseInt(part, 16)), 0n);
}
function numberToV6(value: bigint): string {
  const groups: string[] = [];
  for (let shift = 112n; shift >= 0n; shift -= 16n) {
    groups.push(((value >> shift) & 0xffffn).toString(16));
  }
  return groups.join(":");
}

/** The first, the middle and the last address of a block. */
function cornersOf(network: string, prefix: number, family: 4 | 6): string[] {
  const bits = family === 4 ? 32n : 128n;
  const start = family === 4 ? v4ToNumber(network) : v6ToNumber(network);
  const size = 1n << (bits - BigInt(prefix));
  const values = [start, start + size / 2n, start + size - 1n];
  return values.map((value) => (family === 4 ? numberToV4(value) : numberToV6(value)));
}

describe("the addresses a request may go to", () => {
  it("refuses the first, middle and last address of every IPv4 special-purpose block", () => {
    for (const [network, prefix] of REFUSED_V4) {
      for (const address of cornersOf(network, prefix, 4)) {
        expect(isPublicAddress(address), `${address} in ${network}/${prefix}`).toBe(false);
      }
    }
  });

  it("refuses every IPv6 address outside global unicast, and the special blocks inside it", () => {
    for (const [network, prefix] of [...REFUSED_V6_INSIDE_GLOBAL, ...REFUSED_V6_OUTSIDE_GLOBAL]) {
      for (const address of cornersOf(network, prefix, 6)) {
        expect(isPublicAddress(address), `${address} in ${network}/${prefix}`).toBe(false);
      }
    }
  });

  it("refuses an IPv4 address carried in IPv6, public or not, and is never unwrapped", () => {
    for (const address of [
      "::ffff:8.8.8.8",
      "::ffff:93.184.215.14",
      "::ffff:127.0.0.1",
      "::ffff:0:8.8.8.8",
      "::8.8.8.8",
      "64:ff9b::8.8.8.8",
      "2002:5db8:d70e::1",
      "2001:0:5db8:d70e::1",
    ]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });

  it("passes public addresses on each side of the refused blocks", () => {
    for (const address of [
      "1.1.1.1",
      "8.8.8.8",
      "9.255.255.255",
      "11.0.0.0",
      "93.184.215.14",
      "100.63.255.255",
      "100.128.0.0",
      "172.15.255.255",
      "172.32.0.0",
      "192.0.1.0",
      "192.0.3.0",
      "192.169.0.0",
      "198.17.255.255",
      "198.20.0.0",
      "223.255.255.255",
      "2000::1",
      "2001:200::1",
      "2001:4860:4860::8888",
      "2001:db7:ffff:ffff:ffff:ffff:ffff:ffff",
      "2001:db9::1",
      "2003::1",
      "2606:4700:4700::1111",
      "2620:4f:7fff::1",
      "2620:4f:8001::1",
      "2a00:1450:4001:82a::200e",
      "3ffe:ffff::1",
    ]) {
      expect(isPublicAddress(address), address).toBe(true);
    }
  });

  it("refuses what does not read as one address", () => {
    for (const address of [
      "",
      "not an address",
      "2001:4860:4860::8888%eth0",
      "1.2.3",
      "256.1.1.1",
      "northside-motors.example",
    ]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });
});

const PINNED = { address: "93.184.215.14", family: 4 } as const;

/**
 * A TLS connector that dials nothing. Each connection it is asked for is recorded; when `site` is
 * given it hands back one end of an in-memory pair and plays the site on the other, and when it is
 * not, the connection fails at once, as an address that cannot be reached would.
 */
function noDial(site?: (written: () => string, theirs: Duplex) => void) {
  const asked: ConnectionOptions[] = [];
  const ours: Duplex[] = [];
  let written = "";
  const connect = (options: ConnectionOptions): TLSSocket => {
    asked.push(options);
    const [mine, theirs] = duplexPair();
    // The few socket methods undici calls on a connection it is handed.
    for (const name of ["setNoDelay", "setKeepAlive", "setTimeout", "ref", "unref"]) {
      (mine as unknown as Record<string, () => unknown>)[name] = () => mine;
    }
    ours.push(mine);
    setImmediate(() => {
      if (!site) {
        mine.emit("error", new Error("this test connects to nothing"));
        return;
      }
      theirs.on("data", (chunk: Buffer) => {
        written += chunk.toString("latin1");
      });
      site(() => written, theirs);
      mine.emit("secureConnect");
    });
    return mine as unknown as TLSSocket & Socket;
  };
  return { connect, asked, ours, written: () => written };
}

const init = () => ({
  headers: {
    "User-Agent": "AmbaronBot/1.0 (+https://example.org/bot)",
    "Accept-Encoding": "identity",
  },
  signal: new AbortController().signal,
});

/** Answers once, when a whole request has arrived. */
function answering(answer: string) {
  return (written: () => string, theirs: Duplex) => {
    const check = () => {
      if (written().includes("\r\n\r\n")) {
        theirs.off("data", check);
        theirs.write(answer);
      }
    };
    theirs.on("data", check);
  };
}

describe("the real transport, on a connection that dials nothing", () => {
  it("connects to the checked address under the site's own name, and sends its headers as given", async () => {
    const site = noDial(answering("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nhi"));
    const answer = await pinnedTransport(site.connect)(
      "https://northside-motors.example/contact/",
      init(),
      PINNED,
    );
    let body = "";
    for await (const chunk of answer.body) {
      body += Buffer.from(chunk).toString();
    }
    await answer.release();
    expect(answer.status).toBe(200);
    expect(body).toBe("hi");
    expect(site.asked).toHaveLength(1);
    expect(site.asked[0]).toMatchObject({
      host: PINNED.address,
      port: 443,
      servername: "northside-motors.example",
    });
    expect(site.written()).toContain("GET /contact/ HTTP/1.1\r\n");
    expect(site.written().toLowerCase()).toContain("host: northside-motors.example\r\n");
    expect(site.written().toLowerCase()).toContain("accept-encoding: identity\r\n");
  });

  it("sends a request once, and a 421 is that one request's answer", async () => {
    const site = noDial(answering("HTTP/1.1 421 Misdirected Request\r\ncontent-length: 0\r\n\r\n"));
    const answer = await pinnedTransport(site.connect)(
      "https://northside-motors.example/",
      init(),
      PINNED,
    );
    await answer.release();
    // Leave undici time to send again, as its fetch would after a 421.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(answer.status).toBe(421);
    expect(site.written().split("GET ").length - 1).toBe(1);
    expect(site.asked).toHaveLength(1);
  });

  it("makes a PUT with its body once, when one is asked for, to the checked address", async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const site = noDial((written, theirs) => {
      const check = () => {
        // The answer comes once the whole body has arrived after the headers.
        if (written().endsWith(Buffer.from(bytes).toString("latin1"))) {
          theirs.off("data", check);
          theirs.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
        }
      };
      theirs.on("data", check);
    });
    const answer = await pinnedTransport(site.connect)(
      "https://uploads.example/attachments/1?X-Amz-Signature=abc",
      {
        headers: { "Content-Type": "image/jpeg" },
        signal: new AbortController().signal,
        method: "PUT",
        body: bytes,
      },
      PINNED,
    );
    await answer.release();
    expect(answer.status).toBe(200);
    expect(site.asked.map((options) => options.host)).toEqual([PINNED.address]);
    expect(site.written()).toContain("PUT /attachments/1?X-Amz-Signature=abc HTTP/1.1\r\n");
    expect(site.written().toLowerCase()).toContain(`content-length: ${bytes.byteLength}\r\n`);
    expect(site.written().split("PUT ").length - 1).toBe(1);
  });

  it("fails without dialling when the address cannot be reached, having asked only for it", async () => {
    const site = noDial();
    await expect(
      pinnedTransport(site.connect)("https://northside-motors.example/", init(), PINNED),
    ).rejects.toThrow();
    expect(site.asked.map((options) => options.host)).toEqual([PINNED.address]);
  });

  it("lets the connection go when a body is cut off, and when it is released while still open", async () => {
    const cut = noDial((written, theirs) => {
      answering("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nonly part")(written, theirs);
      theirs.on("data", () => setTimeout(() => theirs.destroy(), 10));
    });
    const answer = await pinnedTransport(cut.connect)(
      "https://northside-motors.example/",
      init(),
      PINNED,
    );
    await expect(
      (async () => {
        for await (const _ of answer.body) {
          // Read until it fails.
        }
      })(),
    ).rejects.toThrow();
    await answer.release();
    expect(cut.ours.every((socket) => socket.destroyed)).toBe(true);

    const open = noDial(answering("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nslow"));
    const held = await pinnedTransport(open.connect)(
      "https://northside-motors.example/",
      init(),
      PINNED,
    );
    await held.release();
    await held.release();
    expect(open.ours.every((socket) => socket.destroyed)).toBe(true);
  });
});
