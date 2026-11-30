// The one rule for an email that is from the dealership of its thread (src/dealers/sender.ts).
// Pure: no database, no network.

import { describe, expect, it } from "vitest";
import { domainOf, isDealershipSender } from "../src/dealers/sender.js";

const thread = { theirAddress: "Sales@Bayside.example" };
const pass = { dmarc: "pass" };

describe("an email from the dealership of its thread", () => {
  it("is the thread's own address, or one on its very domain, with DMARC passed", () => {
    expect(isDealershipSender({ from: "sales@bayside.example", verdicts: pass }, thread)).toBe(
      true,
    );
    expect(isDealershipSender({ from: "Pat@BAYSIDE.example", verdicts: pass }, thread)).toBe(true);
  });

  it("is not a stranger's, a look-alike domain's, or a subdomain's", () => {
    for (const from of [
      "sales@other.example",
      "sales@bayside.example.evil.test",
      "sales@mail.bayside.example",
      "sales@baysideexample",
      "not an address",
    ]) {
      expect(isDealershipSender({ from, verdicts: pass }, thread), from).toBe(false);
    }
  });

  it("is not taken without a DMARC pass, whatever the From says", () => {
    for (const verdicts of [
      { dmarc: "fail" },
      { dmarc: "gray" },
      { dmarc: "unknown" },
      {},
      undefined,
    ]) {
      expect(
        isDealershipSender({ from: "sales@bayside.example", verdicts }, thread),
        JSON.stringify(verdicts),
      ).toBe(false);
    }
  });

  it("reads an address's domain after its last @", () => {
    expect(domainOf("a@b@Shop.example")).toBe("shop.example");
    expect(domainOf("@x.example")).toBe("");
    expect(domainOf("nobody")).toBe("");
  });
});
