// The network layer of the reader of dealers' sites (src/dealers/site-net.ts): which addresses a
// request may go to. Nothing here makes a connection: the addresses are only classified.

import { describe, expect, it } from "vitest";
import { isPublicAddress } from "../src/dealers/site-net.js";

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
